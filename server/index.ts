import { resolve } from "node:path";
import { createForgeWebServer } from "./app.ts";
import { JsonStore } from "./store.ts";
import { BuildWorkflow, workflowOptionsFromEnv } from "./workflow.ts";
import { generationProviderOrError } from "./providers/generation-provider.ts";
import { createStitchDesignerFromEnv } from "./providers/stitch-design.ts";
import {ProjectRuntime} from './project-runtime.ts';
import { describeConfiguration, loadServerEnvironment } from "./config.ts";
import { serverGenerationEvidence } from "./providers/generation-evidence.ts";
// Same files and precedence as Vite: .env.local, then .env; existing variables win.
const loadedFiles = loadServerEnvironment();

const port = Number.parseInt(process.env.FORGEWEB_API_PORT ?? "8787", 10);
const dataDirectory = resolve(process.env.FORGEWEB_DATA_DIR ?? ".forgeweb-data");
const store = new JsonStore(dataDirectory);
await store.initialize();
// An explicitly selected AI mode that cannot be created (missing key, invalid model
// or gateway setting) keeps the server up but refuses builds with a clear message,
// instead of silently falling back to the built-in CRUD builder.
const { provider, configurationError } = generationProviderOrError(process.env, { evidence: serverGenerationEvidence(process.env, dataDirectory) });
const workflow = new BuildWorkflow(store, 180, provider, createStitchDesignerFromEnv(), false, { ...workflowOptionsFromEnv(process.env), configurationError });
const runtime=new ProjectRuntime(workflow.workspace,dataDirectory);
const configuration = { ...describeConfiguration(process.env), ...(configurationError ? { error: configurationError } : {}) };
const server = createForgeWebServer(workflow,undefined,runtime,configuration);

server.listen(port, "127.0.0.1", () => {
  console.log(`ForgeWeb control plane listening on http://127.0.0.1:${port}`);
  console.log(`Persistent data: ${dataDirectory}`);
  console.log(`Configuration files: ${loadedFiles.length ? loadedFiles.join(", ") : "none (process environment only)"}`);
  console.log(provider ? `Generation provider: ${provider.id} (${provider.model})` : "Generation provider: built-in CRUD builder");
  for (const warning of configuration.warnings) console.warn(`Configuration: ${warning}`);
  if (configurationError) console.error(`Configuration error: ${configurationError}`);
  const interrupted = workflow.resumableAfterRestart();
  if (!interrupted.length) return;
  // Resuming can make paid provider calls, so it is automatic only when opted in.
  if (process.env.FORGEWEB_AUTO_RESUME !== "true") { console.log(`${interrupted.length} interrupted build(s) can be resumed from the UI (or set FORGEWEB_AUTO_RESUME=true).`); return; }
  for (const buildId of interrupted) void workflow.retry(buildId).then(() => console.log(`Resumed interrupted build ${buildId}.`), (error: Error) => console.warn(`Build ${buildId} was not resumed: ${error.message}`));
});

const shutdown = () => server.close(()=>{void runtime.shutdown().then(()=>process.exit(0),()=>{console.error('Runtime cleanup incomplete. Inspect Docker containers before restarting.');process.exit(1);});});
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
