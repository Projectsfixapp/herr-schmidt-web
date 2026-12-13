// WebLLM im Worker, damit das Rendern des Avatars im Hauptthread fluessig bleibt.
import { WebWorkerMLCEngineHandler } from "./vendor/web-llm.js";

const handler = new WebWorkerMLCEngineHandler();
self.onmessage = (msg) => handler.onmessage(msg);
