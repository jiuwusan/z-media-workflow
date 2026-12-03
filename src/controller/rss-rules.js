export function rssRulesController(engine) {
  return {
    list(ctx) { ctx.body = { data: engine.settings() }; },
    async create(ctx) { await engine.validateCategories(ctx.request.body); ctx.status = 201; ctx.body = { data: engine.saveRule(ctx.request.body) }; },
    async edit(ctx) { await engine.validateCategories(ctx.request.body); ctx.body = { data: engine.saveRule(ctx.request.body, ctx.params.id) }; },
    reorder(ctx) { engine.reorder(ctx.request.body); ctx.body = { data: { ok: true } }; },
    async toggle(ctx) { ctx.body = { data: await engine.toggle(ctx.params.id, ctx.request.body) }; },
    remove(ctx) { engine.removeRule(ctx.params.id); ctx.body = { data: { removed: true } }; },
    settings(ctx) { ctx.body = { data: engine.setSettings(ctx.request.body) }; },
    async run(ctx) {
      if (ctx.request.body?.background === true) {
        ctx.body = { data: engine.enqueue(ctx.request.body) };
        ctx.status = 202;
        return;
      }
      ctx.body = { data: await engine.run(ctx.request.body) };
    },
    job(ctx) { ctx.body = { data: engine.job(ctx.params.id) }; },
    history(ctx) { ctx.body = { data: engine.history() }; },
    async review(ctx) { ctx.body = { data: await engine.review(ctx.params.id, ctx.request.body) }; }
  };
}
