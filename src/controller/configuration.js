export function configurationController(service) {
  return {
    async get(ctx) { ctx.body = { data: service.get() }; },
    async secret(ctx) { ctx.body = { data: service.getSecret(ctx.request.body?.key) }; },
    async save(ctx) { ctx.body = { data: service.save(ctx.request.body) }; }
  };
}
