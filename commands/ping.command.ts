export default class PingCommand {
  name = "ping";

  async execute(ctx) {
    if (ctx && typeof ctx.emit === "function") {
      await ctx.emit("server_notice", { id: ctx.requestId, from: "deno" }, ctx.requestId);
    }
    return {
      message: "pong",
      requestId: ctx.requestId,
      payload: ctx.data,
    };
  }
}
