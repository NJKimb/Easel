import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createDesk, type DeskOptions } from "../../src/server/http.js";
import type { Studio } from "../../src/server/studio.js";
import type { RunnerChoices } from "../../src/shared/protocol.js";

export const NO_MODELS: RunnerChoices = { models: [], providers: [], defaultModel: "", defaultEffort: "" };

/** A desk on a server of its own, without the site's front door. */
export async function serveDesk(studio: Studio, opts: Omit<DeskOptions, "runnerChoices" | "onClientMessage"> & Partial<DeskOptions>): Promise<{ url: string; port: number; close(): Promise<void> }> {
  const desk = createDesk(studio, { runnerChoices: () => NO_MODELS, onClientMessage: () => undefined, ...opts });
  const server = createServer((req, res) => void desk.handle(req, res));
  server.on("upgrade", (req, socket, head) => desk.upgrade(req, socket, head));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    close: () =>
      new Promise((r) => {
        desk.close();
        server.close(() => r());
        server.closeAllConnections();
      }),
  };
}
