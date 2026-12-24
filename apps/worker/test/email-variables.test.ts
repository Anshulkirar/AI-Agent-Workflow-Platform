import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";
import { emailVariables } from "../src/email-variables.js";

let url = "";
const server = createServer((request, response) => {
  if (request.headers["x-internal-token"] !== "secret") return response.writeHead(401).end();
  if (request.url !== "/internal/password-resets/live/link") return response.writeHead(404).end();
  response.end(JSON.stringify({ resetUrl: "http://app/reset-password#token=abc" }));
});
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => void server.close());

const reset = (resetId: string) => ({ template: "password_reset", variables: { resetId } });
const auth = (token = "secret") => ({ url, headers: { "x-internal-token": token } });

test("asks the auth service for the reset link at send time", async () => {
  assert.equal((await emailVariables(reset("live"), auth()))?.resetUrl, "http://app/reset-password#token=abc");
});
test("drops a stale reset, retries on any other failure", async () => {
  assert.equal(await emailVariables(reset("stale"), auth()), null);
  await assert.rejects(emailVariables(reset("live"), auth("wrong")));
});
test("leaves other emails alone", async () => {
  assert.deepEqual(await emailVariables({ template: "welcome", variables: { name: "Ada" } }, auth()), { name: "Ada" });
});
