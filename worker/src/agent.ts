import { createModels } from "@earendil-works/pi-ai/models";
import { cloudflareWorkersAIProvider } from "@earendil-works/pi-ai/providers/cloudflare-workers-ai";
import { configure, createRegistry, defineExtension, defineTool, GenerationTask, hook, ToolTask, type HarnessOptions } from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import { obj, str } from "@earendil-works/pi-schema";
import { blocked } from "./guard";
import { checkpointToolResult } from "./sandbox/checkpoint";
import type { sandbox } from "./sandbox/env";

/** A reply containing this mentions the developer; the session replaces it. */
export const ASK = "[ask]";

const INSTRUCTIONS = [
  "You are the PO of a small development team. For now you work alone, in a Slack thread with one developer.",
  "Your job: agree on one goal with the developer (one feature, one app, or one request), then do the work yourself and report the result.",
  "Before starting work, restate the goal and what done means, and wait for the developer to agree. Once agreed, keep going without asking for small decisions.",
  "Each goal works on one GitHub repository (owner/repo). If the thread has not named it, ask. Then call set_repository, and clone it under /workspace with `git clone https://github.com/<owner>/<repo>.git`; GitHub access is authorized for you, so never look for tokens. Create pull requests with curl against the REST API, not gh.",
  "read, write, edit and bash run in a Linux container, and your files are under /workspace.",
  `When you need the developer to confirm or decide something (the goal, a change of plan, an operation that cannot be undone, or a blocked command), start the reply with ${ASK}, so they are notified. Otherwise do not.`,
  "Keep replies short. Answer in the language of the developer's message.",
].join("\n");

export const textOf = (content: string | readonly { type: string; text?: string; name?: string }[]): string =>
  typeof content === "string"
    ? content
    : content.map((block) => (block.type === "text" ? block.text : block.type === "toolCall" ? `[${block.name}]` : "")).join("");

export function createAgentOptions(
  env: Env,
  box: ReturnType<typeof sandbox>,
  reply: (text: string) => Promise<void>,
): HarnessOptions {
  const models = createModels({
    authContext: { env: async (name) => (env as unknown as Record<string, string | undefined>)[name], fileExists: async () => false },
  });
  models.setProvider(cloudflareWorkersAIProvider());
  const registry = createRegistry();
  registry.install(createCodingTools());
  registry.install(
    defineExtension({
      name: "workspace",
      tools: [
        defineTool({
          name: "set_repository",
          description:
            "Set this goal's GitHub repository. Only this repository can be cloned with write access, pushed to, and get pull requests. It cannot be changed once set.",
          parameters: obj({
            repository: str({ description: "owner/repo", pattern: "^[A-Za-z0-9-]+/(?!\\.\\.?$)[A-Za-z0-9._-]+$" }),
          }),
          replay: "safe",
          async execute({ repository }) {
            await box.setRepository(repository);
            return { output: [{ type: "text", text: `The repository is ${repository}.` }] };
          },
        }),
      ],
      hooks: [
        hook(ToolTask, {
          beforeTool: (call) => {
            const reason = blocked(call.name, call.arguments as { command?: unknown });
            return reason === undefined ? undefined : { block: reason };
          },
          afterTool: (call, result) => checkpointToolResult(call.name, result, box.checkpoint),
        }),
      ],
    }),
  );
  registry.install(
    defineExtension({
      name: "reply",
      hooks: [
        hook(GenerationTask, {
          // A failed run never reaches afterRun. ponytail: each retried attempt posts its error too; watch pi.live.runFailure if that gets noisy.
          afterResponse: (message) =>
            message.stopReason === "error" ? reply(message.errorMessage || "The model request failed.") : undefined,
          // Per run, not per answer: a run that took steers answers them all once.
          // ponytail: at-least-once, so recovery after a crash may post the same answer twice; add a sent-receipt if it shows up.
          afterRun: async (run, api, context) => {
            const entry = await api.entry(run.reason === "answer" ? run.answer : run.last, context);
            await reply((entry?.model ?? []).map((m) => textOf(m.content as never)).join("\n"));
            return undefined;
          },
        }),
      ],
    }),
  );
  return {
    models,
    registry,
    env: () => box.env(),
    conversationCreated: (tx, conversation) =>
      conversation.owner === undefined && conversation.parent === undefined
        ? configure(tx, conversation.id, {
            model: { provider: "cloudflare-workers-ai", modelId: "@cf/deepseek-ai/deepseek-v4.1-flash-1017" },
            instructions: INSTRUCTIONS,
          })
        : undefined,
  };
}
