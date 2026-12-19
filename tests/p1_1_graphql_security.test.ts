import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, describe, it } from 'node:test';
import { parse } from 'graphql';
import { createApp } from '../server.ts';
import { createChatWithMembersTx } from '../src/db/repository.ts';
import {
  analyzeGraphqlDocument,
  isGraphqlIntrospectionAllowed,
  MAX_GRAPHQL_ALIASES,
  MAX_GRAPHQL_COST,
  MAX_GRAPHQL_DEPTH,
  validateGraphqlQuery,
} from '../src/graphql.ts';
import { resetStore } from '../src/store.ts';

let server: http.Server;
let baseUrl = '';
let userToken = '';
let chatId = 0;

async function postGraphql(
  body: Record<string, unknown>,
  token = userToken,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}/graphql`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

describe('P1-1: GraphQL AST Security & Production Introspection Guard (SEC-05)', () => {
  before(async () => {
    resetStore();
    const app = createApp();
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });

    const regRes = await fetch(`${baseUrl}/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'gql_tester',
        password: 'Password123!',
        display_name: 'GraphQL Tester',
      }),
    });
    const regData = (await regRes.json()) as { user: { id: number } };
    assert.equal(regRes.status, 200);

    const loginRes = await fetch(`${baseUrl}/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'gql_tester',
        password: 'Password123!',
      }),
    });
    const loginData = (await loginRes.json()) as { token: string };
    assert.equal(loginRes.status, 200);
    userToken = loginData.token;
    assert.ok(userToken);

    const { chat } = await createChatWithMembersTx({
      kind: 'group',
      title: 'GraphQL Security Room',
      description: null,
      topic: null,
      isPrivate: 0,
      userId: regData.user.id,
    });
    chatId = chat.id;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('allows message literals and variables with many curly braces (AST depth ignores strings)', async () => {
    const inlineBody = '{{{{{{{{{{{{{{{{{{{{ Привет {мир} }}}}}}}}}}}}}}}}}}}}';
    const inlineRes = await postGraphql({
      query: `mutation { sendMessage(chatId: ${chatId}, body: "${inlineBody}") { id body } }`,
    });
    assert.equal(inlineRes.status, 200);
    const inlineMsg = (inlineRes.data.data as { sendMessage: { body: string } }).sendMessage;
    assert.equal(inlineMsg.body, inlineBody);

    const varBody = '{'.repeat(50) + 'json_like' + '}'.repeat(50);
    const varRes = await postGraphql({
      query: 'mutation Send($cid: Int!, $b: String!) { sendMessage(chatId: $cid, body: $b) { id body } }',
      variables: { cid: chatId, b: varBody },
    });
    assert.equal(varRes.status, 200);
    const varMsg = (varRes.data.data as { sendMessage: { body: string } }).sendMessage;
    assert.equal(varMsg.body, varBody);
  });

  it('rejects overly deep AST queries directly and through fragment spreads', async () => {
    // Generic AST depth > MAX_GRAPHQL_DEPTH (9 levels)
    const deepAst = parse('{ l1 { l2 { l3 { l4 { l5 { l6 { l7 { l8 { l9 } } } } } } } } }');
    assert.throws(
      () => analyzeGraphqlDocument(deepAst, { maxDepth: MAX_GRAPHQL_DEPTH }),
      /глубина GraphQL-запроса/i,
    );

    // Fragment-based depth > 8 in AST analyzer
    const deepFragmentAst = parse(`
      query DeepFrag {
        l1 { ...F2 }
      }
      fragment F2 on Obj { l2 { ...F3 } }
      fragment F3 on Obj { l3 { l4 { l5 { l6 { l7 { l8 { l9 } } } } } } }
    `);
    assert.throws(
      () => analyzeGraphqlDocument(deepFragmentAst, { maxDepth: MAX_GRAPHQL_DEPTH }),
      /глубина GraphQL-запроса/i,
    );

    // HTTP rejection on valid schema query exceeding depth 8 (9 levels via __schema)
    const deepIntrospection = await postGraphql({
      query: '{ __schema { types { fields { args { type { ofType { ofType { ofType { name } } } } } } } } }',
    });
    assert.equal(deepIntrospection.status, 400);
    assert.ok(Array.isArray(deepIntrospection.data.errors));
  });

  it('rejects cyclic fragments with 400 and guards standalone AST traversal', async () => {
    const cyclicQuery = `
      query Cyclic {
        me { ...FragA }
      }
      fragment FragA on User { id ...FragB }
      fragment FragB on User { username ...FragA }
    `;
    const astCheck = validateGraphqlQuery(cyclicQuery);
    assert.equal(astCheck.ok, false);

    assert.throws(
      () => analyzeGraphqlDocument(parse(cyclicQuery)),
      /циклический фрагмент/i,
    );

    const res = await postGraphql({ query: cyclicQuery });
    assert.equal(res.status, 400);
    assert.ok((res.data.errors as Array<{ message: string }>).length > 0);
  });

  it('rejects alias amplification, excessive field cost, malformed inputs, and token floods', async () => {
    // 16 aliases > MAX_GRAPHQL_ALIASES (15)
    const manyAliases = Array.from({ length: MAX_GRAPHQL_ALIASES + 1 }, (_, i) => `a${i}: me { id }`).join(' ');
    const aliasRes = await postGraphql({ query: `{ ${manyAliases} }` });
    assert.equal(aliasRes.status, 400);
    assert.match(String((aliasRes.data.errors as Array<{ message: string }>)[0]?.message), /алиасов/i);

    // 10 aliased chats queries: aliases <= 15, but cost = 10 * (10 + 3) = 130 > MAX_GRAPHQL_COST (100)
    const highCostAliases = Array.from(
      { length: 10 },
      (_, i) => `c${i}: chats { id title topic }`,
    ).join(' ');
    const costRes = await postGraphql({ query: `{ ${highCostAliases} }` });
    assert.equal(costRes.status, 400);
    assert.match(String((costRes.data.errors as Array<{ message: string }>)[0]?.message), /сложность/i);

    // Legitimate query with limit=200 + chats + me stays well under MAX_GRAPHQL_COST
    const normalRes = await postGraphql({
      query: `
        query Normal($cid: Int!) {
          me { id username display_name role }
          chats { id kind title }
          messages(chatId: $cid, limit: 200) { id body sender_id created_at }
        }
      `,
      variables: { cid: chatId },
    });
    assert.equal(normalRes.status, 200);
    assert.ok((normalRes.data.data as { me: { id: number } }).me.id > 0);

    // Invalid variables type (array) -> 400
    const badVarsRes = await postGraphql({
      query: '{ me { id } }',
      variables: ['invalid'] as unknown as Record<string, unknown>,
    });
    assert.equal(badVarsRes.status, 400);

    // Token flood (> 1024 tokens) -> 400
    const tokenFlood = validateGraphqlQuery(`{ ${'me { id } '.repeat(350)} }`);
    assert.equal(tokenFlood.ok, false);
  });

  it('disables GraphQL introspection by default in NODE_ENV=production unless KRUG_GRAPHQL_INTROSPECTION=1', async () => {
    const prevNodeEnv = process.env['NODE_ENV'];
    const prevFlag = process.env['KRUG_GRAPHQL_INTROSPECTION'];

    try {
      // 1. Development (default): introspection allowed
      delete process.env['KRUG_GRAPHQL_INTROSPECTION'];
      process.env['NODE_ENV'] = 'test';
      assert.equal(isGraphqlIntrospectionAllowed(), true);
      const devSchema = await postGraphql({ query: '{ __schema { queryType { name } } }' });
      assert.equal(devSchema.status, 200);
      assert.equal(
        ((devSchema.data.data as { __schema: { queryType: { name: string } } }).__schema.queryType.name),
        'Query',
      );

      // 2. Production (default): __schema and __type rejected with 400
      process.env['NODE_ENV'] = 'production';
      delete process.env['KRUG_GRAPHQL_INTROSPECTION'];
      assert.equal(isGraphqlIntrospectionAllowed(), false);

      const prodSchema = await postGraphql({ query: '{ __schema { queryType { name } } }' });
      assert.equal(prodSchema.status, 400);
      assert.ok((prodSchema.data.errors as unknown[]).length > 0);

      const prodType = await postGraphql({ query: '{ __type(name: "User") { name } }' });
      assert.equal(prodType.status, 400);
      assert.ok((prodType.data.errors as unknown[]).length > 0);

      // Regular queries and __typename continue to work in production
      const prodMe = await postGraphql({ query: '{ me { __typename id username } }' });
      assert.equal(prodMe.status, 200);

      // 3. Production with KRUG_GRAPHQL_INTROSPECTION=1: introspection re-enabled
      process.env['KRUG_GRAPHQL_INTROSPECTION'] = '1';
      assert.equal(isGraphqlIntrospectionAllowed(), true);
      const prodOverride = await postGraphql({ query: '{ __schema { queryType { name } } }' });
      assert.equal(prodOverride.status, 200);
    } finally {
      if (prevNodeEnv === undefined) {
        delete process.env['NODE_ENV'];
      } else {
        process.env['NODE_ENV'] = prevNodeEnv;
      }
      if (prevFlag === undefined) {
        delete process.env['KRUG_GRAPHQL_INTROSPECTION'];
      } else {
        process.env['KRUG_GRAPHQL_INTROSPECTION'] = prevFlag;
      }
    }
  });
});
