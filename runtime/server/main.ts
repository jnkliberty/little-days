import { chmodSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createLocalServices } from './local.ts';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './store.ts';
import { createBabyBuddyClient } from './babybuddy.ts';
import { createSessionService } from './session.ts';
import { createRecords } from './records.ts';
import { createTimers } from './timers.ts';
import { createPhotos } from './photos.ts';
import { createRouter } from './router.ts';
import { createApp } from './app.ts';
import { createHousehold } from './household.ts';
import { createCare } from './care.ts';
import { createAI } from './ai.ts';
import { createAlerts } from './alerts.ts';
import { careLinkConfigured, createCareIntegration } from './integration.ts';
import { readTrustedAccounts } from './session.ts';

const origin = process.env.LITTLE_DAYS_ORIGIN;
const baseUrl = process.env.BABYBUDDY_URL;
const storage = process.env.LITTLE_DAYS_STORAGE || 'babybuddy';
if (!['sqlite','babybuddy'].includes(storage)) throw new Error('Unknown storage mode.');
if (!origin) throw new Error('LITTLE_DAYS_ORIGIN is required.');
if (storage === 'babybuddy' && !baseUrl) throw new Error('BABYBUDDY_URL is required.');
if (new URL(origin).protocol !== 'https:') throw new Error('The app requires HTTPS.');
process.umask(0o077);
const path = resolve(process.env.LITTLE_DAYS_DB || 'data/little-days.sqlite');
mkdirSync(dirname(path), {recursive: true, mode: 0o700});
if (storage === 'sqlite' && !existsSync(path)) throw new Error('The local database is missing.');
const db = new DatabaseSync(path);
chmodSync(path, 0o600);
const store = createStore(db);
if (storage !== 'sqlite' && store.getSetting('app','storageMode')) throw new Error('A local database cannot use remote storage.');
const local = storage === 'sqlite' ? createLocalServices(db,store) : null;
function remoteSessions() {
  const credentialPath = process.env.LITTLE_DAYS_CREDENTIALS_FILE;
  if (!credentialPath || !baseUrl) throw new Error('Remote account settings are required.');
  let accounts;
  try { accounts = readTrustedAccounts(readFileSync(credentialPath, 'utf8'), store.getSetting('app','people')); }
  catch { throw new Error('Invalid household credentials file.'); }
  return createSessionService({store,babyBuddy:createBabyBuddyClient({baseUrl}),accounts});
}
const sessions = local?.sessions ?? remoteSessions();
const passcodeOff = process.env.LITTLE_DAYS_PASSCODE === 'off';
const alerts = createAlerts({store, sessions, pushContact: process.env.LITTLE_DAYS_PUSH_CONTACT, passcodeOff});
function remoteCareServices() {
  const records = createRecords({store, sessions, requireVersions: true});
  const timers = createTimers({store, sessions, records, onTakeOverSaved: (session, opId) => alerts.onWrite(session, opId)});
  return {records, timers};
}
const {records, timers} = local ?? remoteCareServices();
const photos = local?.photos ?? createPhotos({store, sessions, baseUrl:baseUrl!, requireVersions: true});
const household = createHousehold({store, sessions, records, requireDutyVersion:true});
// An install with an existing care consumer sets LITTLE_DAYS_CARE_SOURCE to the value that consumer already reads.
const care = createCare({store, sessions, source: process.env.LITTLE_DAYS_CARE_SOURCE});
const ai = createAI({store, records});
const router = createRouter({store, records, timers, photos, household, care, ai, alerts});
const mappedUserId = process.env.LITTLE_DAYS_INTEGRATION_USER_ID && /^\d{1,20}$/.test(process.env.LITTLE_DAYS_INTEGRATION_USER_ID) ? Number(process.env.LITTLE_DAYS_INTEGRATION_USER_ID) : undefined;
const integration = createCareIntegration({care, sessions, token: process.env.LITTLE_DAYS_CARE_TOKEN, subjectId: process.env.INTEGRATION_SUBJECT_ID, userId: mappedUserId});
const webDir = fileURLToPath(new URL('../web/', import.meta.url));
const careLink = careLinkConfigured({token: process.env.LITTLE_DAYS_CARE_TOKEN, subjectId: process.env.INTEGRATION_SUBJECT_ID, userId: mappedUserId});
// Trust X-Forwarded-For only behind a single trusted proxy. Otherwise phones behind one proxy share its limit.
// Set LITTLE_DAYS_PASSCODE=off only when the network itself keeps strangers out (for example a private tailnet): anyone who reaches the app can then choose an adult.
const app = createApp({sessions, origin, webDir, domain: router.handle, integration, careLink, ai: ai.status().available, trustProxy: process.env.LITTLE_DAYS_TRUST_PROXY === 'true', passcodeOff});
if (passcodeOff) console.warn('The household passcode is off (LITTLE_DAYS_PASSCODE=off). Anyone who reaches this app can sign in.');
else if (!sessions.passcodeSet()) console.warn('No household passcode is set. Nobody can sign in. Run deploy/set_passcode.sh.');
const port = Number(process.env.PORT || 18084);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid app port.');
function finishStops() {
  try { if (local?.finishDue().length) alerts.onTimerChange(); }
  catch { console.error('Unable to finish a timer. It will be retried.'); }
}
if (local) finishStops();
const worker = local ? setInterval(finishStops, 1000) : null;
alerts.start();
app.listen(port, process.env.HOST || '127.0.0.1', () => console.log('Little Days gateway started.'));
app.requestTimeout = 30000;
app.headersTimeout = 15000;
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (worker) clearInterval(worker);
    void alerts.stop().finally(() => app.close(() => { store.close(); process.exit(0); }));
  });
}
