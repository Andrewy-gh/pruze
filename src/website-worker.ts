import { parentPort, workerData } from "node:worker_threads";
import { extractSite } from "./website.js";

// Structured cloning converts the downloaded Buffer to a Uint8Array.
const { bytes, rule, type } = workerData;
parentPort!.postMessage(extractSite(Buffer.from(bytes), rule, type));
