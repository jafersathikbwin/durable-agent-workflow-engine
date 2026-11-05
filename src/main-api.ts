import { supportTicketAgent } from './ai/support-ticket.js';
import { createApi } from './api/server.js';
import { parseApiKeys, storeFromEnv, ticketSchema } from './config.js';
import { log } from './log.js';
import { registry } from './sdk/define.js';
import { startTracing } from './telemetry.js';

const stopTracing = startTracing('workflow-api');
const apiKeys = parseApiKeys(process.env.API_KEYS);
const store = await storeFromEnv();
const server = createApi({
  store,
  apiKeys,
  workflows: registry(supportTicketAgent),
  inputSchemas: { [supportTicketAgent.name]: ticketSchema },
});
const port = Number(process.env.PORT ?? 3000);
server.listen(port, () => log.info({ port }, 'API listening'));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.once(sig, () => {
    server.close(
      () => void Promise.all([store.close(), stopTracing()]).then(() => process.exit(0)),
    );
    server.closeAllConnections();
  });
}
