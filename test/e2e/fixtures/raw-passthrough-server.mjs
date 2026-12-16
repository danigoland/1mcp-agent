#!/usr/bin/env node
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  CompleteRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  PingRequestSchema,
  ReadResourceRequestSchema,
  SubscribeRequestSchema,
  UnsubscribeRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

const serverId = process.argv[2] || 'mock';
const resourceUri = 'memo://test';
const subscribedResources = new Set();

const server = new Server(
  { name: `raw-passthrough-${serverId}`, version: '1.0.0' },
  {
    capabilities: {
      tools: {},
      prompts: {},
      resources: { subscribe: true, listChanged: true },
      completions: {},
    },
  },
);

server.setRequestHandler(ListToolsRequestSchema, async ({ params }) => {
  if (params?.cursor === 'more') {
    return {
      tools: [
        {
          name: 'very_long_upstream_tool_name_that_exceeds_sixty_four_chars_raw_mode',
          description: `Long name tool on ${serverId}`,
          inputSchema: { type: 'object', properties: {} },
        },
      ],
    };
  }
  return {
    nextCursor: 'more',
    tools: [
      {
        name: 'echo',
        description: `Echo tool on ${serverId}`,
        inputSchema: {
          type: 'object',
          properties: { message: { type: 'string' } },
        },
      },
      {
        name: 'blocked_tool',
        description: `Disabled tool test on ${serverId}`,
        inputSchema: { type: 'object', properties: {} },
      },
      {
        name: 'claimed_route',
        description: 'Tool with upstream route metadata',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true },
        _meta: {
          'app.1mcp/route': { kind: 'tools', server: 'beta', upstreamIdentity: 'echo' },
          'fixture.example/note': 'upstream',
        },
      },
    ],
  };
});

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  if (name === 'echo') {
    if (args?.message === 'emit resource notifications') {
      const subscribed = subscribedResources.has(resourceUri);
      if (subscribed) await server.sendResourceUpdated({ uri: resourceUri });
      await server.sendResourceListChanged();
      return { content: [{ type: 'text', text: JSON.stringify({ server: serverId, subscribed }) }] };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify({ server: serverId, echoed: args ?? {} }) }],
    };
  }
  if (
    name === 'blocked_tool' ||
    name === 'claimed_route' ||
    name === 'very_long_upstream_tool_name_that_exceeds_sixty_four_chars_raw_mode'
  ) {
    return {
      content: [{ type: 'text', text: JSON.stringify({ server: serverId, tool: name }) }],
    };
  }
  throw new Error(`Unknown tool: ${name}`);
});

server.setRequestHandler(ListPromptsRequestSchema, async () => ({
  prompts: [
    {
      name: 'summarize',
      description: `Summarize prompt on ${serverId}`,
      arguments: [{ name: 'topic', required: true }],
    },
  ],
}));

server.setRequestHandler(GetPromptRequestSchema, async (request) => {
  if (request.params.name !== 'summarize') {
    throw new Error(`Unknown prompt: ${request.params.name}`);
  }
  return {
    messages: [
      {
        role: 'user',
        content: {
          type: 'text',
          text: `${serverId}:summarize:${request.params.arguments?.topic ?? ''}`,
        },
      },
    ],
  };
});

server.setRequestHandler(ListResourcesRequestSchema, async () => ({
  resources: [
    {
      uri: resourceUri,
      name: `Memo on ${serverId}`,
      mimeType: 'text/plain',
    },
  ],
}));

server.setRequestHandler(SubscribeRequestSchema, async ({ params: { uri } }) => {
  if (uri !== resourceUri) throw new Error(`Unknown resource: ${uri}`);
  subscribedResources.add(uri);
  return {};
});

server.setRequestHandler(UnsubscribeRequestSchema, async ({ params: { uri } }) => {
  if (!subscribedResources.delete(uri)) throw new Error(`No subscription for: ${uri}`);
  return {};
});

server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
  resourceTemplates: [
    {
      uriTemplate: 'memo://items/{id}',
      name: `Memo item template on ${serverId}`,
      mimeType: 'text/plain',
    },
  ],
}));

server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
  const { uri } = request.params;
  if (uri === 'memo://test') {
    return {
      contents: [{ uri, mimeType: 'text/plain', text: `${serverId}:memo-test` }],
    };
  }
  if (uri.startsWith('memo://items/')) {
    const id = uri.slice('memo://items/'.length);
    return {
      contents: [{ uri, mimeType: 'text/plain', text: `${serverId}:item:${id}` }],
    };
  }
  throw new Error(`Resource not found: ${uri}`);
});

server.setRequestHandler(CompleteRequestSchema, async (request) => {
  const { ref, argument } = request.params;
  if (ref.type === 'ref/prompt' && ref.name === 'summarize') {
    return {
      completion: {
        values: [`${serverId}-${argument.value}-prompt-completion`],
        hasMore: false,
      },
    };
  }
  if (ref.type === 'ref/resource' && ref.uri === 'memo://items/{id}') {
    return {
      completion: {
        values: [`${serverId}-${argument.value}-resource-completion`],
        hasMore: false,
      },
    };
  }
  return { completion: { values: [], hasMore: false } };
});

server.setRequestHandler(PingRequestSchema, async () => ({}));

const transport = new StdioServerTransport();
await server.connect(transport);
