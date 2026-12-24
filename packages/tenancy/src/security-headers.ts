// Security response headers, the same for every backend service.
import { fastifyHelmet } from "@fastify/helmet";
import type { FastifyInstance } from "fastify";

/**
 * Call right after creating the app, before any other hook: a hook that rejects a request
 * (bad token, wrong origin) ends it, so headers added later would be missing from the answer.
 */
export function registerSecurityHeaders(app: FastifyInstance, { production }: { production: boolean }) {
  // Invoked directly, not through app.register(), which would add its hook after all of ours.
  void fastifyHelmet(app, {
    global: true,
    // These services answer with data, never pages: a browser may load nothing from a response.
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    // Tells browsers to use only HTTPS for a year. They ignore it over plain HTTP.
    strictTransportSecurity: production ? { maxAge: 31_536_000, includeSubDomains: false } : false,
    xFrameOptions: { action: "deny" },
    referrerPolicy: { policy: "no-referrer" },
  });
}
