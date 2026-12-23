// SPDX-License-Identifier: GPL-3.0-only
// Copyright (c) tang-edge contributors

import { beforeEach, describe, expect, it, mock } from "bun:test";
import type { LambdaEvent } from "hono/aws-lambda";
import { generateExchangeKey } from "../../src/crypto/keygen";
import { jwkPublic, jwkThumbprint } from "../../src/crypto/jwk-utils";
import type { ECPublicJWK, TangJWS } from "../../src/storage/types";

type Attribute = { S: string };
type KeyInput = { Key: { pk: Attribute } };
type ItemInput = { Item: { pk: Attribute; value: Attribute } };
type Send = (req: Request) => Response | Promise<Response>;

const store = new Map<string, string>();
const names = () => Array.from(store.keys());
const get = async (key: string) => store.get(key) ?? null;
const set = async (key: string, value: string) => {
  store.set(key, value);
};
const remove = async (key: string) => {
  store.delete(key);
};

mock.module("@aws-sdk/client-dynamodb", () => ({
  DynamoDBClient: class {
    send = (command: { run: () => Promise<unknown> }) => command.run();
  },
  GetItemCommand: class {
    constructor(private readonly input: KeyInput) {}
    run = async () => ({ Item: { value: { S: await get(this.input.Key.pk.S) } } });
  },
  PutItemCommand: class {
    constructor(private readonly input: ItemInput) {}
    run = () => set(this.input.Item.pk.S, this.input.Item.value.S);
  },
  DeleteItemCommand: class {
    constructor(private readonly input: KeyInput) {}
    run = () => remove(this.input.Key.pk.S);
  },
  ScanCommand: class {
    run = async () => ({ Items: names().map((S) => ({ pk: { S } })) });
  },
}));

mock.module("@netlify/blobs", () => ({
  getStore: () => ({
    get,
    set,
    delete: remove,
    list: async () => ({ blobs: names().map((key) => ({ key })) }),
  }),
}));

mock.module("@vercel/kv", () => ({
  kv: {
    get: async (key: string) => JSON.parse(store.get(key) ?? "null"),
    set,
    del: remove,
    scan: async () => ["0", names()],
  },
}));

process.env.NETLIFY_SITE_ID = "site-id";
process.env.NETLIFY_TOKEN = "netlify-token";
process.env.ROTATE_TOKEN = "rotate-token";

const { handler } = await import("../../src/platforms/aws-lambda");
const { default: netlify } = await import("../../src/platforms/netlify");
const { default: vercel } = await import("../../src/platforms/vercel");

const sendToLambda: Send = async (req) => {
  const { hostname, pathname } = new URL(req.url);
  const result = await handler({
    version: "2.0",
    routeKey: "$default",
    rawPath: pathname,
    rawQueryString: "",
    headers: Object.fromEntries(req.headers),
    body: (await req.text()) || null,
    isBase64Encoded: false,
    requestContext: { domainName: hostname, http: { method: req.method, path: pathname } },
  } as LambdaEvent);
  return new Response(result.body, { status: result.statusCode, headers: result.headers });
};

const platforms: [string, Send][] = [
  ["AWS Lambda", sendToLambda],
  ["Netlify", netlify],
  ["Vercel", vercel.fetch],
];

describe.each(platforms)("%s entry point", (_platform, send) => {
  beforeEach(() => store.clear());

  it("creates keys in storage and advertises them", async () => {
    const res = await send(new Request("https://tang.example/adv"));

    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/jose+json");
    expect(names()).toHaveLength(2);
  });

  it("performs a key exchange with an advertised key", async () => {
    const adv = await send(new Request("https://tang.example/adv"));
    const { payload } = (await adv.json()) as TangJWS;
    const { keys } = JSON.parse(Buffer.from(payload, "base64url").toString()) as { keys: ECPublicJWK[] };
    const exchangeKey = keys.find((key) => key.key_ops?.includes("deriveKey"))!;
    const thp = await jwkThumbprint(exchangeKey, "S256");

    const res = await send(
      new Request(`https://tang.example/rec/${thp}`, {
        method: "POST",
        body: JSON.stringify(jwkPublic(generateExchangeKey())),
      }),
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ kty: "EC", crv: "P-521", alg: "ECMR" });
  });

  it("reads ROTATE_TOKEN from the environment", async () => {
    const res = await send(
      new Request("https://tang.example/rotate", {
        method: "POST",
        headers: { Authorization: "Bearer rotate-token" },
      }),
    );

    expect(res.status).toBe(200);
  });
});
