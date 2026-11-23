import { DurableObject } from "cloudflare:workers";
import type { Duplex } from "./connection";
import { startupOptions, TRUST_ENV } from "./image";
import { serial } from "../serial";
import { findInstallation, type Repository } from "./egress";

/** Internal binding only: do not expose this DO's RPC through a public HTTP route. */
export class Workspace extends DurableObject<Env> {
  private readonly exclusive = serial();

  /** Opens the pi-env daemon in this goal's container, starting the container if needed. */
  async daemon(token: string): Promise<Duplex> {
    return this.exclusive(async () => {
      const container = this.ctx.container;
      if (!container) throw new Error("sandbox_unconfigured");
      if (!container.running) {
        const snapshot = await this.ctx.storage.get<ContainerSnapshot>("snapshot");
        container.start(startupOptions(container.images.base!, snapshot));
      }
      // Intercepts last until the container stops, so they are registered again every time.
      await this.intercept(await this.ctx.storage.get<Repository>("repository"));
      await (await container.exec(["mkdir", "-p", "/workspace"])).exitCode;
      const daemon = await container.exec(["pi-env", "serve", "--token", token], {
        cwd: "/workspace",
        env: { ...TRUST_ENV },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
      return { stdin: daemon.stdin!, stdout: daemon.stdout! };
    });
  }

  /** Fixes the goal's work repository, the only one the container's GitHub requests get a token for. */
  setRepository(repository: string): Promise<void> {
    return this.exclusive(async () => {
      const current = await this.ctx.storage.get<Repository>("repository");
      if (current && current.repository.toLowerCase() !== repository.toLowerCase())
        throw new Error(`This goal already works on ${current.repository}; start a new thread for ${repository}`);
      // Looked up again for the same repository too: a reinstalled App has a new installation id.
      const found = await findInstallation(this.env, current?.repository ?? repository);
      await this.ctx.storage.put("repository", found);
      if (this.ctx.container?.running) await this.intercept(found);
    });
  }

  private async intercept(repository: Repository | undefined): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("sandbox_unconfigured");
    const egress = (this.ctx.exports as unknown as Record<string, (init: { props?: Repository }) => Fetcher>).Egress!({ props: repository });
    await container.interceptOutboundHttps("*", egress);
    await container.interceptOutboundHttp("*", egress);
  }

  /** False when the container is not running: its files are already the last snapshot's, or lost with it. */
  checkpoint(): Promise<boolean> {
    return this.exclusive(async () => {
      if (!this.ctx.container?.running) return false;
      await this.snapshot();
      return true;
    });
  }

  private async snapshot(): Promise<void> {
    const container = this.ctx.container;
    if (!container) throw new Error("sandbox_unconfigured");
    const snapshot = await container.snapshotContainer({ name: "workspace" });
    await this.ctx.storage.put("snapshot", snapshot);
    console.info("sandbox_checkpoint_saved", { id: snapshot.id, size: snapshot.size });
  }
}
