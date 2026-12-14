#!/usr/bin/env node

import { Server, ProtocolError, ProtocolErrorCode } from '@modelcontextprotocol/server';
import type { CallToolResult, ListToolsResult, Tool, ToolAnnotations } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createRequire } from 'node:module';

import { BluematadorApiClient } from './api-client.js';
import {
  BluematadorConfig,
  AWSIntegrationData,
  AzureIntegrationData,
  InviteUserData,
  EmailNotificationData,
  PagerDutyNotificationData,
  OpsGenieNotificationData,
  SNSNotificationData,
  VictorOpsNotificationData,
  SquadCastNotificationData,
  ServiceNowNotificationData,
  CreateMuteRuleData,
  MuteRuleSchedule,
  MetricsQuery,
  MetricGraph,
  GroupSeries,
  EventCounts,
  Event,
  MuteRule
} from './types.js';

const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: true };
const ADDS_DATA: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };
const DESTRUCTIVE_IDEMPOTENT: ToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true };
const TOGGLE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true };

// Tools that silence alerts count as destructive: an agent should not mute
// monitors or turn off a notification channel without a confirmation.
const ANNOTATIONS_BY_TOOL: Record<string, ToolAnnotations> = {
  create_mute_rule: DESTRUCTIVE,
};

const ANNOTATIONS_BY_VERB: Record<string, ToolAnnotations> = {
  get: READ_ONLY,
  list: READ_ONLY,
  create: ADDS_DATA,
  invite: ADDS_DATA,
  enable: TOGGLE,
  mute: DESTRUCTIVE,
  disable: DESTRUCTIVE_IDEMPOTENT,
  update: DESTRUCTIVE_IDEMPOTENT,
  delete: DESTRUCTIVE_IDEMPOTENT,
};

function formatNumber(value: number): string {
  return String(Number(Math.abs(value) >= 1 ? value.toFixed(2) : value.toPrecision(3)));
}

function formatUnit(graph: MetricGraph): string {
  const numerator = graph.numerator.unitShort || graph.numerator.unit;
  const denominator = graph.denominator.unitShort || graph.denominator.unit;
  return denominator ? `${numerator}/${denominator}` : numerator;
}

const SERIES_SHOWN = 25;

interface SeriesSummary {
  label: string;
  count: number;
  last: number;
  min: number;
  max: number;
  maxAt: string;
  avg: number;
}

function summarizeSeries(series: GroupSeries): SeriesSummary {
  const points = series.points.filter(([, value]) => Number.isFinite(value));
  const label = Object.entries(series.group ?? {}).map(([key, value]) => `${key}=${value}`).join(', ') || 'all';
  const peak = points.reduce<[string, number] | undefined>((best, point) => (!best || point[1] > best[1] ? point : best), undefined);
  return {
    label,
    count: points.length,
    last: points[points.length - 1]?.[1] ?? NaN,
    min: points.reduce((min, [, value]) => Math.min(min, value), Infinity),
    max: peak?.[1] ?? NaN,
    maxAt: peak?.[0] ?? '',
    avg: points.reduce((sum, [, value]) => sum + value, 0) / points.length,
  };
}

function summarizeGraph(graph: MetricGraph): SeriesSummary[] {
  return graph.series
    .map(summarizeSeries)
    .filter((summary) => summary.count > 0)
    .sort((a, b) => b.max - a.max);
}

function formatMetricGraph(graph: MetricGraph, summaries: SeriesSummary[], agg: string): string {
  const lines = summaries.slice(0, SERIES_SHOWN).map((s) =>
    `- ${s.label}: last ${formatNumber(s.last)}, min ${formatNumber(s.min)}, max ${formatNumber(s.max)} at ${s.maxAt}, avg ${formatNumber(s.avg)} (${s.count} points)`
  );
  if (summaries.length > SERIES_SHOWN) {
    lines.push(`- ${summaries.length - SERIES_SHOWN} more series not shown. Narrow the groups or pass include_points to see them.`);
  }
  return [`${graph.metric} (${formatUnit(graph)}, ${agg}): ${summaries.length} series, highest max first`, ...lines].join('\n');
}

function formatEventCounts(counts: EventCounts): string {
  return Object.entries(counts ?? {}).map(([bucket, bySeverity = {}]) => {
    const name = bucket.charAt(0).toUpperCase() + bucket.slice(1);
    const totals = Object.entries(bySeverity)
      .map(([severity, days]) => `${severity} ${Object.values(days ?? {}).reduce((sum, n) => sum + (Number(n) || 0), 0)}`)
      .join(', ');
    const daily = Object.entries(bySeverity).flatMap(([severity, days]) => {
      const nonZero = Object.entries(days ?? {})
        .filter(([, n]) => Number(n) > 0)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([day, n]) => `${day.slice(0, 10)} ${n}`);
      return nonZero.length > 0 ? [`  ${severity}: ${nonZero.join(', ')}`] : [];
    });
    return [`${name}: ${totals}`, ...daily].join('\n');
  }).join('\n\n');
}

const RELATED_EVENTS_SHOWN = 10;

type Lookup<T> =
  | { kind: 'found'; items: T[] }
  | { kind: 'skipped'; reason: string }
  | { kind: 'failed'; reason: string };

function describeMuteScope(rule: MuteRule): string {
  const monitors = Object.entries(rule.monitors ?? {}).flatMap(([service, names]) => names.map((name) => `${service} ${name}`));
  return monitors.length > 0 ? `only monitors ${monitors.join(', ')}` : 'all monitors';
}

function formatEventContext(event: Event, related: Lookup<Event>, mutes: Lookup<MuteRule>, days: number): string {
  const source = event.source;
  const lines = [
    `${event.typeText} (${event.severity})`,
    event.summaryText,
    `Event ID: ${event.id}`,
    `Opened: ${event.opened}. ${event.closed ? `Closed: ${event.closed}.` : 'Still active.'}`,
    `Muted by Bluematador: ${event.muted ? 'yes' : 'no'}${event.hidden ? ' (hidden)' : ''}`,
    '',
    `Resource: ${source?.label || source?.text || 'unknown'}`,
    `ARN: ${source?.ref?.arn ?? 'none'}`,
    `Type: ${source?.ref?.refType ?? 'unknown'}`,
  ];
  if (source?.tags?.length) {
    lines.push(`Tags: ${source.tags.map((tag) => `${tag.key}=${tag.value}`).join(', ')}`);
  }
  if (event.detailTexts?.length) {
    lines.push('', 'Details:', ...event.detailTexts.map((detail) => `- ${detail}`));
  }
  if (event.links?.length) {
    lines.push('', 'Links:', ...event.links.map((link) => `- ${link.text}: ${link.url}`));
  }

  lines.push('');
  if (related.kind === 'found') {
    const items = related.items;
    lines.push(`${items.length} other event${items.length === 1 ? '' : 's'} on this resource in the last ${days} days`);
    if (items.length > 0) {
      const byType = new Map<string, number>();
      for (const other of items) byType.set(other.typeText, (byType.get(other.typeText) ?? 0) + 1);
      lines.push(`By type: ${[...byType].sort(([, a], [, b]) => b - a).map(([type, count]) => `${type} ${count}`).join(', ')}`);
      lines.push(`Most recent ${Math.min(items.length, RELATED_EVENTS_SHOWN)}:`);
      lines.push(...items.slice(0, RELATED_EVENTS_SHOWN).map((other) =>
        `- ${other.opened} ${other.typeText} (${other.severity}), ${other.closed ? `closed ${other.closed}` : 'still active'}, ID ${other.id}`
      ));
    }
  } else {
    lines.push(`Related events were not checked: ${related.reason}`);
  }

  lines.push('');
  if (mutes.kind === 'found') {
    lines.push(mutes.items.length > 0 ? 'Mute rules scoped to this resource ARN:' : 'No mute rules scoped to this resource ARN.');
    lines.push(...mutes.items.map((rule) => `- ${rule.id}: ${rule.hide ? 'hides' : 'mutes'} ${describeMuteScope(rule)}`));
    lines.push('Rules scoped by project, region, or monitor alone are not checked here. "Muted by Bluematador" above is the API\'s own answer.');
  } else {
    lines.push(`Mute rules were not checked: ${mutes.reason}`);
  }

  lines.push('', 'For metrics, call get_metrics for this resource. Group labels differ per metric (EC2 uses instance_id).');
  return lines.join('\n');
}

// Resolves to the package root from both src/ (tsx) and dist/ (published build).
const PACKAGE_VERSION: string = createRequire(import.meta.url)('../package.json').version;

// Tool arguments that carry credentials. integrationId is the VictorOps REST key and sourceInstance the SquadCast webhook URL.
const SECRET_ARGS = ['apiKey', 'apikey', 'secret', 'password', 'serviceSecret', 'secretAccessKey', 'integrationId', 'sourceInstance'];

function withAnnotations(tools: Tool[]): Tool[] {
  return tools.map((tool) => ({
    ...tool,
    annotations: { ...(ANNOTATIONS_BY_TOOL[tool.name] ?? ANNOTATIONS_BY_VERB[tool.name.split('_')[0]] ?? DESTRUCTIVE) },
  }));
}

class BluematadorMCPServer {
  private apiClient: BluematadorApiClient | null = null;
  private readonly accountId: string | null = null;
  private credentialsError: string | null = null;

  constructor(apiKey?: string, accountId?: string, baseUrl?: string) {
    // Get credentials from constructor args or environment variables
    const finalApiKey = apiKey || process.env.BLUEMATADOR_API_KEY;
    const finalAccountId = accountId || process.env.BLUEMATADOR_ACCOUNT_ID;
    const finalBaseUrl = baseUrl || process.env.BLUEMATADOR_BASE_URL || 'https://app.bluematador.com';

    // Check if credentials are missing, but don't throw - store the error message instead
    if (!finalApiKey || !finalAccountId) {
      const missingCreds = [];
      if (!finalApiKey) missingCreds.push('BLUEMATADOR_API_KEY');
      if (!finalAccountId) missingCreds.push('BLUEMATADOR_ACCOUNT_ID');

      this.credentialsError = [
        '❌ Missing Bluematador credentials: ' + missingCreds.join(', '),
        '',
        '📋 Please provide credentials as environment variables.',
        '',
        '📖 See the setup documentation in the README for configuration instructions:',
        '   https://github.com/bluematador/blue-matador-mcp-server#quick-start',
        '',
        '🔑 Get your credentials from:',
        '   https://app.bluematador.com/ur/app#/account/apikeys'
      ].join('\n');
    } else {
      // Only initialize the API client if we have credentials
      this.accountId = finalAccountId;
      this.apiClient = new BluematadorApiClient({
        apiKey: finalApiKey,
        baseUrl: finalBaseUrl
      });
    }
  }

  private createServer(): Server {
    const server = new Server(
      {
        name: 'bluematador-mcp-server',
        version: PACKAGE_VERSION,
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );
    server.onerror = (error) => console.error('[MCP Error]', error);
    this.setupToolHandlers(server);
    return server;
  }

  private formatResourceInfo(source: any): string {
    if (!source) return '🔍 Resource: Unknown';

    // Detect resource type and get appropriate icon
    const { icon, serviceType } = this.getResourceTypeInfo(source);

    let resourceInfo = `${icon} **${serviceType}:** ${source.label || source.text || 'Unknown'}\n`;

    // Add ARN or Azure ID
    if (source.ref && source.ref.arn) {
      const refType = source.ref.refType || 'resource';
      const isAzure = refType.toLowerCase().includes('azure') || source.ref.arn.includes('azure');
      const arnIcon = isAzure ? '🔷' : '🟠';
      resourceInfo += `${arnIcon} **${isAzure ? 'Azure ID' : 'ARN'}:** ${source.ref.arn}\n`;
    }

    // Add tags/labels (show most important ones first)
    if (source.tags && source.tags.length > 0) {
      const importantTags = source.tags.filter((tag: any) =>
        ['Name', 'Environment', 'Project', 'Owner', 'Application'].includes(tag.key)
      );
      const otherTags = source.tags.filter((tag: any) =>
        !['Name', 'Environment', 'Project', 'Owner', 'Application'].includes(tag.key)
      );

      const allTags = [...importantTags, ...otherTags];
      const tagList = allTags
        .map((tag: any) => `${tag.key}=${tag.value}`)
        .join(', ');
      resourceInfo += `🏷️ **Tags:** ${tagList}\n`;
    }

    // Add additional descriptive text if different from label
    if (source.text && source.text !== source.label) {
      resourceInfo += `📋 **Details:** ${source.text}`;
    }

    return resourceInfo.trim();
  }

  private getResourceTypeInfo(source: any): { icon: string; serviceType: string } {
    const arn = (source.ref && source.ref.arn) ? source.ref.arn : '';
    const label = source.label || '';

    // AWS Services
    if (arn.includes(':ec2:')) {
      if (arn.includes(':instance/')) return { icon: '🖥️', serviceType: 'EC2 Instance' };
      if (arn.includes(':volume/')) return { icon: '💾', serviceType: 'EBS Volume' };
      if (arn.includes(':security-group/')) return { icon: '🛡️', serviceType: 'Security Group' };
      if (arn.includes(':vpc/')) return { icon: '🌐', serviceType: 'VPC' };
      if (arn.includes(':subnet/')) return { icon: '🔀', serviceType: 'Subnet' };
    }

    if (arn.includes(':rds:')) return { icon: '🗄️', serviceType: 'RDS Database' };
    if (arn.includes(':s3:')) return { icon: '🪣', serviceType: 'S3 Bucket' };
    if (arn.includes(':sqs:')) return { icon: '📬', serviceType: 'SQS Queue' };
    if (arn.includes(':lambda:')) return { icon: '⚡', serviceType: 'Lambda Function' };
    if (arn.includes(':route53:')) return { icon: '🌍', serviceType: 'Route53 Zone' };
    if (arn.includes(':elasticloadbalancing:')) return { icon: '⚖️', serviceType: 'Load Balancer' };
    if (arn.includes(':ecs:')) return { icon: '📦', serviceType: 'ECS Service' };
    if (arn.includes(':eks:')) return { icon: '☸️', serviceType: 'EKS Cluster' };
    if (arn.includes(':cloudfront:')) return { icon: '🌐', serviceType: 'CloudFront Distribution' };
    if (arn.includes(':sns:')) return { icon: '📢', serviceType: 'SNS Topic' };
    if (arn.includes(':dynamodb:')) return { icon: '⚡', serviceType: 'DynamoDB Table' };
    if (arn.includes(':redshift:')) return { icon: '🔺', serviceType: 'Redshift Cluster' };

    // Azure Services
    if (arn.includes('/Microsoft.Compute/virtualMachines/')) return { icon: '🖥️', serviceType: 'Azure VM' };
    if (arn.includes('/Microsoft.Storage/storageAccounts/')) return { icon: '🪣', serviceType: 'Storage Account' };
    if (arn.includes('/Microsoft.Sql/servers/')) return { icon: '🗄️', serviceType: 'Azure SQL' };
    if (arn.includes('/Microsoft.Web/sites/')) return { icon: '🌐', serviceType: 'App Service' };
    if (arn.includes('/Microsoft.ContainerService/')) return { icon: '☸️', serviceType: 'AKS Cluster' };
    if (arn.includes('/Microsoft.Network/')) return { icon: '🔀', serviceType: 'Network Resource' };

    // Generic fallback
    if (arn.includes('azure')) return { icon: '🔷', serviceType: 'Azure Resource' };
    if (arn.includes('aws')) return { icon: '🟠', serviceType: 'AWS Resource' };

    return { icon: '🔍', serviceType: 'Resource' };
  }

  private formatDetailedError(error: any, toolName: string, args: any): string {
    const timestamp = new Date().toISOString();
    let errorInfo = `\n🔍 **Error Details:**\n`;
    errorInfo += `📅 **Time:** ${timestamp}\n`;
    errorInfo += `🛠️ **Tool:** ${toolName}\n`;

    // HTTP status information
    const status = error.status || (error.response && error.response.status);
    if (status) {
      errorInfo += `📊 **HTTP Status:** ${status}\n`;
    }

    // Error message
    const message = error.message || 'Unknown error';
    errorInfo += `💬 **Error Message:** ${message}\n`;

    // Response data if available
    if (error.response && error.response.data) {
      const responseData = typeof error.response.data === 'string'
        ? error.response.data
        : JSON.stringify(error.response.data, null, 2);

      errorInfo += `📄 **Response Data:**\n\`\`\`\n${responseData}\n\`\`\`\n`;
    }

    // Request information (sanitized)
    if (args) {
      const sanitizedArgs = { ...args };
      for (const key of SECRET_ARGS) {
        if (sanitizedArgs[key]) sanitizedArgs[key] = '***REDACTED***';
      }

      errorInfo += `📋 **Request Parameters:**\n\`\`\`json\n${JSON.stringify(sanitizedArgs, null, 2)}\n\`\`\`\n`;
    }

    // Error stack trace (development info)
    if (error.stack) {
      const stackLines = error.stack.split('\n').slice(0, 5); // First 5 lines only
      errorInfo += `🔧 **Stack Trace (first 5 lines):**\n\`\`\`\n${stackLines.join('\n')}\n\`\`\`\n`;
    }

    // Network/Connection specific information
    if (error.code) {
      errorInfo += `🌐 **Error Code:** ${error.code}\n`;
    }

    if (error.config && error.config.url) {
      errorInfo += `🔗 **Request URL:** ${error.config.url}\n`;
    }

    if (error.config && error.config.method) {
      errorInfo += `📡 **HTTP Method:** ${error.config.method.toUpperCase()}\n`;
    }

    // Axios specific error information
    if (error.response && error.response.headers) {
      const contentType = error.response.headers['content-type'];
      if (contentType) {
        errorInfo += `📄 **Response Content-Type:** ${contentType}\n`;
      }
    }

    // Request timeout information
    if (error.timeout || error.code === 'ETIMEDOUT') {
      errorInfo += `⏱️ **Timeout:** Request timed out\n`;
    }

    // Connection errors
    if (error.code === 'ECONNREFUSED') {
      errorInfo += `❌ **Connection:** Connection refused - API server may be down\n`;
    }

    if (error.code === 'ENOTFOUND') {
      errorInfo += `❌ **DNS:** Could not resolve hostname\n`;
    }

    // Additional troubleshooting suggestions
    errorInfo += `\n💡 **Troubleshooting Suggestions:**\n`;

    if (status === 401) {
      errorInfo += `- Verify your API key is correct and has not expired\n`;
      errorInfo += `- Check if your account has the necessary permissions\n`;
    } else if (status === 403) {
      errorInfo += `- Your API key may not have permission for this resource\n`;
      errorInfo += `- Check if the account ID is correct\n`;
    } else if (status === 404) {
      errorInfo += `- Verify the resource ID exists in your account\n`;
      errorInfo += `- Check if the resource was recently deleted\n`;
    } else if (status === 429) {
      errorInfo += `- You're making requests too quickly - implement rate limiting\n`;
      errorInfo += `- Wait a few seconds and try again\n`;
    } else if (status >= 500) {
      errorInfo += `- Bluematador API server is experiencing issues\n`;
      errorInfo += `- Try again in a few minutes\n`;
    } else if (error.code === 'ECONNREFUSED' || error.code === 'ENOTFOUND') {
      errorInfo += `- Check your internet connection\n`;
      errorInfo += `- Verify the API base URL is correct\n`;
    }

    return errorInfo;
  }

  private setupToolHandlers(server: Server): void {
    server.setRequestHandler('tools/list', async (): Promise<ListToolsResult> => {
      return {
        tools: withAnnotations([
          {
            name: 'create_aws_integration',
            description: 'Create a new AWS integration in Bluematador',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the AWS integration'
                },
                roleArn: {
                  type: 'string',
                  description: 'AWS IAM role ARN for Bluematador to assume'
                },
                externalId: {
                  type: 'string',
                  description: 'External ID for the AWS role'
                }
              },
              required: ['name', 'roleArn', 'externalId']
            }
          },
          {
            name: 'create_azure_integration',
            description: 'Create a new Azure integration in Bluematador',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the Azure integration'
                },
                subscriptionId: {
                  type: 'string',
                  description: 'Azure subscription ID'
                },
                tenantId: {
                  type: 'string',
                  description: 'Azure tenant ID'
                },
                applicationId: {
                  type: 'string',
                  description: 'Azure application (client) ID'
                },
                secret: {
                  type: 'string',
                  description: 'Azure client secret'
                }
              },
              required: ['name', 'subscriptionId', 'tenantId', 'applicationId', 'secret']
            }
          },
          {
            name: 'list_integrations',
            description: 'List all integrations for a Bluematador account',
            inputSchema: {
              type: 'object',
              properties: {
              },
              required: []
            }
          },
          {
            name: 'update_aws_integration',
            description: 'Update an existing AWS integration',
            inputSchema: {
              type: 'object',
              properties: {
                inboundId: {
                  type: 'string',
                  description: 'Integration ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the AWS integration'
                },
                roleArn: {
                  type: 'string',
                  description: 'AWS IAM role ARN for Bluematador to assume'
                },
                externalId: {
                  type: 'string',
                  description: 'External ID for the AWS role'
                }
              },
              required: ['inboundId', 'name', 'roleArn', 'externalId']
            }
          },
          {
            name: 'update_azure_integration',
            description: 'Update an existing Azure integration',
            inputSchema: {
              type: 'object',
              properties: {
                inboundId: {
                  type: 'string',
                  description: 'Integration ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the Azure integration'
                },
                subscriptionId: {
                  type: 'string',
                  description: 'Azure subscription ID'
                },
                tenantId: {
                  type: 'string',
                  description: 'Azure tenant ID'
                },
                applicationId: {
                  type: 'string',
                  description: 'Azure application (client) ID'
                },
                secret: {
                  type: 'string',
                  description: 'Azure client secret'
                }
              },
              required: ['inboundId', 'name', 'subscriptionId', 'tenantId', 'applicationId', 'secret']
            }
          },
          {
            name: 'enable_integration',
            description: 'Enable a Bluematador integration',
            inputSchema: {
              type: 'object',
              properties: {
                inboundId: {
                  type: 'string',
                  description: 'Integration ID (UUID format)'
                }
              },
              required: ['inboundId']
            }
          },
          {
            name: 'disable_integration',
            description: 'Disable a Bluematador integration',
            inputSchema: {
              type: 'object',
              properties: {
                inboundId: {
                  type: 'string',
                  description: 'Integration ID (UUID format)'
                }
              },
              required: ['inboundId']
            }
          },
          {
            name: 'delete_integration',
            description: 'Delete a Bluematador integration',
            inputSchema: {
              type: 'object',
              properties: {
                inboundId: {
                  type: 'string',
                  description: 'Integration ID (UUID format)'
                }
              },
              required: ['inboundId']
            }
          },
          // Events Management
          {
            name: 'get_opened_events',
            description: 'Get Bluematador events that were opened within a time period',
            inputSchema: {
              type: 'object',
              properties: {
                start: {
                  type: 'string',
                  description: 'Start time in ISO 8601 format (e.g., 2023-10-23T21:44:58Z)'
                },
                end: {
                  type: 'string',
                  description: 'End time in ISO 8601 format (e.g., 2023-10-24T21:44:58Z)'
                },
                project: {
                  type: 'string',
                  description: 'Project ID to filter events (optional)'
                }
              },
              required: ['start', 'end']
            }
          },
          {
            name: 'get_active_events',
            description: 'Get currently active Bluematador events',
            inputSchema: {
              type: 'object',
              properties: {
                project: {
                  type: 'string',
                  description: 'Project ID to filter events (optional)'
                }
              },
              required: []
            }
          },
          {
            name: 'get_event_context',
            description: 'Everything needed to act on one event: the event and its details, the affected resource (ARN, type, tags), other events on the same resource, and mute rules that cover it. Use this before investigating or fixing an alert.',
            inputSchema: {
              type: 'object',
              properties: {
                event_id: {
                  type: 'string',
                  description: 'Event ID, from get_active_events or get_opened_events'
                },
                days: {
                  type: 'number',
                  description: 'How many days back to look for the event and for related events (default 7)'
                }
              },
              required: ['event_id']
            }
          },
          {
            name: 'get_active_events_summary',
            description: 'Get summary of active events for the last 30 days',
            inputSchema: {
              type: 'object',
              properties: {
                project: {
                  type: 'string',
                  description: 'Project ID to filter events (optional)'
                }
              },
              required: []
            }
          },
          // Projects
          {
            name: 'list_projects',
            description: 'List all Bluematador projects for an account',
            inputSchema: {
              type: 'object',
              properties: {
              },
              required: []
            }
          },
          // Users Management
          {
            name: 'list_users',
            description: 'List all users in a Bluematador account',
            inputSchema: {
              type: 'object',
              properties: {
              },
              required: []
            }
          },
          {
            name: 'invite_users',
            description: 'Invite users to a Bluematador account',
            inputSchema: {
              type: 'object',
              properties: {
                users: {
                  type: 'array',
                  description: 'Array of users to invite',
                  items: {
                    type: 'object',
                    properties: {
                      email: {
                        type: 'string',
                        format: 'email',
                        description: 'User email address'
                      },
                      admin: {
                        type: 'boolean',
                        description: 'Whether the user should have admin privileges'
                      }
                    },
                    required: ['email', 'admin']
                  }
                }
              },
              required: ['users']
            }
          },
          // Notifications
          {
            name: 'list_notifications',
            description: 'List all notification integrations for an account',
            inputSchema: {
              type: 'object',
              properties: {
              },
              required: []
            }
          },
          {
            name: 'create_email_notification',
            description: 'Create an email notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                email: {
                  type: 'string',
                  format: 'email',
                  description: 'Email address to send notifications to'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['email', 'severities']
            }
          },
          {
            name: 'create_pagerduty_notification',
            description: 'Create a PagerDuty notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the PagerDuty integration'
                },
                account: {
                  type: 'string',
                  description: 'PagerDuty account name'
                },
                serviceName: {
                  type: 'string',
                  description: 'PagerDuty service name'
                },
                serviceSecret: {
                  type: 'string',
                  description: 'PagerDuty service integration key'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['name', 'account', 'serviceName', 'serviceSecret', 'severities']
            }
          },
          {
            name: 'enable_notification',
            description: 'Enable a notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                }
              },
              required: ['outboundId']
            }
          },
          {
            name: 'disable_notification',
            description: 'Disable a notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                }
              },
              required: ['outboundId']
            }
          },
          {
            name: 'delete_notification',
            description: 'Delete a notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                }
              },
              required: ['outboundId']
            }
          },
          // Mute Rules
          {
            name: 'list_mute_rules',
            description: 'List mute rules for an account',
            inputSchema: {
              type: 'object',
              properties: {
                includeInactive: {
                  type: 'boolean',
                  description: 'Include inactive mute rules (optional)'
                }
              },
              required: []
            }
          },
          {
            name: 'create_mute_rule',
            description: 'Create a mute rule to suppress alerts',
            inputSchema: {
              type: 'object',
              properties: {
                hide: {
                  type: 'boolean',
                  description: 'If true, hide events completely. If false, show but mute them.'
                },
                resource: {
                  type: 'object',
                  description: 'Specific resource to mute (optional)',
                  properties: {
                    arn: {
                      type: 'string',
                      description: 'Resource ARN/ID'
                    },
                    refType: {
                      type: 'string',
                      description: 'Resource reference type (e.g., aws_arn, azure_id)'
                    }
                  }
                },
                projects: {
                  type: 'array',
                  description: 'Project IDs to apply mute rule to (optional)',
                  items: {
                    type: 'string'
                  }
                },
                regions: {
                  type: 'array',
                  description: 'AWS/Azure regions to apply mute rule to (optional)',
                  items: {
                    type: 'string'
                  }
                },
                schedule: {
                  type: 'object',
                  description: 'Schedule for when the mute rule is active (optional). If omitted, the rule is always active.',
                  properties: {
                    start: {
                      type: 'string',
                      description: 'Start time in ISO 8601 format (e.g., "2025-01-01T00:00:00Z")'
                    },
                    end: {
                      type: 'string',
                      description: 'End time in ISO 8601 format (e.g., "2025-01-01T23:59:59Z")'
                    },
                    timezone: {
                      type: 'string',
                      description: 'IANA Time Zone Database name (e.g., "UTC", "America/New_York")'
                    },
                    repeatIntervalDays: {
                      type: 'number',
                      description: 'Optional number of days for schedule repetition'
                    }
                  },
                  required: ['start', 'end', 'timezone']
                }
              },
              required: ['hide']
            }
          },
          {
            name: 'get_mute_regions',
            description: 'Get available AWS and Azure regions for mute rules',
            inputSchema: {
              type: 'object',
              properties: {
              },
              required: []
            }
          },
          // Additional Notification Types
          {
            name: 'create_opsgenie_notification',
            description: 'Create an OpsGenie notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the OpsGenie integration'
                },
                apikey: {
                  type: 'string',
                  description: 'OpsGenie API key'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['name', 'apikey', 'severities']
            }
          },
          {
            name: 'create_sns_notification',
            description: 'Create an AWS SNS notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the SNS integration'
                },
                topicArn: {
                  type: 'string',
                  description: 'AWS SNS topic ARN'
                },
                accessKeyId: {
                  type: 'string',
                  description: 'AWS access key ID'
                },
                secretAccessKey: {
                  type: 'string',
                  description: 'AWS secret access key'
                },
                sendResolve: {
                  type: 'boolean',
                  description: 'Send resolution notifications'
                },
                sendJson: {
                  type: 'boolean',
                  description: 'Send notifications as JSON'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['name', 'topicArn', 'accessKeyId', 'secretAccessKey', 'sendResolve', 'sendJson', 'severities']
            }
          },
          {
            name: 'create_victorops_notification',
            description: 'Create a VictorOps notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the VictorOps integration'
                },
                integrationId: {
                  type: 'string',
                  description: 'VictorOps integration ID'
                },
                routingKey: {
                  type: 'string',
                  description: 'VictorOps routing key'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['name', 'integrationId', 'routingKey', 'severities']
            }
          },
          {
            name: 'create_squadcast_notification',
            description: 'Create a SquadCast notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the SquadCast integration'
                },
                sourceInstance: {
                  type: 'string',
                  description: 'SquadCast source instance URL'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['name', 'sourceInstance', 'severities']
            }
          },
          {
            name: 'create_servicenow_notification',
            description: 'Create a ServiceNow notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                name: {
                  type: 'string',
                  description: 'Name for the ServiceNow integration'
                },
                instanceName: {
                  type: 'string',
                  description: 'ServiceNow instance name'
                },
                username: {
                  type: 'string',
                  description: 'ServiceNow username'
                },
                password: {
                  type: 'string',
                  description: 'ServiceNow password'
                },
                sourceInstance: {
                  type: 'string',
                  description: 'ServiceNow source instance'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['name', 'instanceName', 'username', 'password', 'sourceInstance', 'severities']
            }
          },
          // Update Notification Methods
          {
            name: 'update_email_notification',
            description: 'Update an email notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                },
                email: {
                  type: 'string',
                  format: 'email',
                  description: 'Email address to send notifications to'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['outboundId', 'email', 'severities']
            }
          },
          {
            name: 'update_pagerduty_notification',
            description: 'Update a PagerDuty notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the PagerDuty integration'
                },
                account: {
                  type: 'string',
                  description: 'PagerDuty account name'
                },
                serviceName: {
                  type: 'string',
                  description: 'PagerDuty service name'
                },
                serviceSecret: {
                  type: 'string',
                  description: 'PagerDuty service integration key'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['outboundId', 'name', 'account', 'serviceName', 'serviceSecret', 'severities']
            }
          },
          {
            name: 'update_opsgenie_notification',
            description: 'Update an OpsGenie notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the OpsGenie integration'
                },
                apikey: {
                  type: 'string',
                  description: 'OpsGenie API key'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['outboundId', 'name', 'apikey', 'severities']
            }
          },
          {
            name: 'update_sns_notification',
            description: 'Update an AWS SNS notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the SNS integration'
                },
                topicArn: {
                  type: 'string',
                  description: 'AWS SNS topic ARN'
                },
                accessKeyId: {
                  type: 'string',
                  description: 'AWS access key ID'
                },
                secretAccessKey: {
                  type: 'string',
                  description: 'AWS secret access key'
                },
                sendResolve: {
                  type: 'boolean',
                  description: 'Send resolution notifications'
                },
                sendJson: {
                  type: 'boolean',
                  description: 'Send notifications as JSON'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['outboundId', 'name', 'topicArn', 'accessKeyId', 'secretAccessKey', 'sendResolve', 'sendJson', 'severities']
            }
          },
          {
            name: 'update_victorops_notification',
            description: 'Update a VictorOps notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the VictorOps integration'
                },
                integrationId: {
                  type: 'string',
                  description: 'VictorOps integration ID'
                },
                routingKey: {
                  type: 'string',
                  description: 'VictorOps routing key'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['outboundId', 'name', 'integrationId', 'routingKey', 'severities']
            }
          },
          {
            name: 'update_squadcast_notification',
            description: 'Update a SquadCast notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the SquadCast integration'
                },
                sourceInstance: {
                  type: 'string',
                  description: 'SquadCast source instance URL'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['outboundId', 'name', 'sourceInstance', 'severities']
            }
          },
          {
            name: 'update_servicenow_notification',
            description: 'Update a ServiceNow notification integration',
            inputSchema: {
              type: 'object',
              properties: {
                outboundId: {
                  type: 'string',
                  description: 'Notification ID (UUID format)'
                },
                name: {
                  type: 'string',
                  description: 'Name for the ServiceNow integration'
                },
                instanceName: {
                  type: 'string',
                  description: 'ServiceNow instance name'
                },
                username: {
                  type: 'string',
                  description: 'ServiceNow username'
                },
                password: {
                  type: 'string',
                  description: 'ServiceNow password'
                },
                sourceInstance: {
                  type: 'string',
                  description: 'ServiceNow source instance'
                },
                severities: {
                  type: 'array',
                  description: 'Event severities to include (e.g., ["alert", "warning", "anomaly"])',
                  items: {
                    type: 'string'
                  }
                }
              },
              required: ['outboundId', 'name', 'instanceName', 'username', 'password', 'sourceInstance', 'severities']
            }
          },
          // Metrics
          {
            name: 'get_metrics',
            description: 'Query Bluematador metrics. Returns one line per series with the last, min, max (and when it happened), and average values, highest max first. Pass include_points for the raw time series.',
            inputSchema: {
              type: 'object',
              properties: {
                metrics: {
                  type: 'array',
                  items: { type: 'string' },
                  minItems: 1,
                  description: 'Metric names to query (e.g., ["aws.ec2.cpu_utilization.percent"])'
                },
                agg: {
                  type: 'string',
                  description: 'Aggregation function (e.g., "avg", "max", "min", "sum")'
                },
                start: {
                  type: 'string',
                  description: 'Start time in ISO 8601 format'
                },
                end: {
                  type: 'string',
                  description: 'End time in ISO 8601 format'
                },
                groups: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Label dimensions to split the series by. Labels differ per metric (e.g., ["instance_id"] for aws.ec2.cpu_utilization.percent). An unknown label returns no series. Optional.'
                },
                include_points: {
                  type: 'boolean',
                  description: 'Also return every raw [timestamp, value] point. Off by default; the summary per series is usually enough.'
                }
              },
              required: ['metrics', 'agg', 'start', 'end']
            }
          },
          // Advanced Mute Rules
          {
            name: 'get_mute_monitors',
            description: 'Get available monitors for mute rules',
            inputSchema: {
              type: 'object',
              properties: {
              },
              required: []
            }
          },
          {
            name: 'get_mute_resources',
            description: 'Get available resources for mute rules with pagination',
            inputSchema: {
              type: 'object',
              properties: {
                page: {
                  type: 'number',
                  description: 'Page number for pagination (optional)'
                },
                pageSize: {
                  type: 'number',
                  description: 'Number of resources per page (optional)'
                }
              },
              required: []
            }
          },
          {
            name: 'delete_mute_rule',
            description: 'Delete a mute rule',
            inputSchema: {
              type: 'object',
              properties: {
                muteId: {
                  type: 'string',
                  description: 'Mute rule ID to delete'
                }
              },
              required: ['muteId']
            }
          },
          {
            name: 'mute_monitors_by_service',
            description: 'Mute monitors for specific services (e.g., SQS, RDS, EC2) by creating a targeted mute rule',
            inputSchema: {
              type: 'object',
              properties: {
                serviceName: {
                  type: 'string',
                  description: 'Service name (e.g., "sqs", "rds", "ec2", "lambda")'
                },
                monitorNames: {
                  type: 'array',
                  description: 'Specific monitor names to mute (optional - if not provided, all monitors for the service will be retrieved and muted)',
                  items: {
                    type: 'string'
                  }
                },
                hide: {
                  type: 'boolean',
                  description: 'If true, hide events completely. If false, show but mute them.',
                  default: false
                },
                projects: {
                  type: 'array',
                  description: 'Project IDs to apply mute rule to (optional)',
                  items: {
                    type: 'string'
                  }
                },
                regions: {
                  type: 'array',
                  description: 'AWS/Azure regions to apply mute rule to (optional)',
                  items: {
                    type: 'string'
                  }
                },
                schedule: {
                  type: 'object',
                  description: 'Schedule for when the mute rule is active (optional). If omitted, the rule is always active.',
                  properties: {
                    start: {
                      type: 'string',
                      description: 'Start time in ISO 8601 format (e.g., "2025-01-01T00:00:00Z")'
                    },
                    end: {
                      type: 'string',
                      description: 'End time in ISO 8601 format (e.g., "2025-01-01T23:59:59Z")'
                    },
                    timezone: {
                      type: 'string',
                      description: 'IANA Time Zone Database name (e.g., "UTC", "America/New_York")'
                    },
                    repeatIntervalDays: {
                      type: 'number',
                      description: 'Optional number of days for schedule repetition'
                    }
                  },
                  required: ['start', 'end', 'timezone']
                }
              },
              required: ['serviceName']
            }
          },
          {
            name: 'mute_resources_by_wildcard',
            description: 'Mute monitors for resources using wildcard patterns (e.g., "sqs-*", "*-prod", "app-*-db")',
            inputSchema: {
              type: 'object',
              properties: {
                resourcePattern: {
                  type: 'string',
                  description: 'Wildcard pattern to match resource names/ARNs (e.g., "sqs-*", "*-prod", "app-*-db"). Use * for any characters.'
                },
                serviceType: {
                  type: 'string',
                  description: 'Filter by service type (optional, e.g., "sqs", "rds", "ec2", "lambda")'
                },
                hide: {
                  type: 'boolean',
                  description: 'If true, hide events completely. If false, show but mute them.',
                  default: false
                },
                projects: {
                  type: 'array',
                  description: 'Project IDs to apply mute rule to (optional)',
                  items: {
                    type: 'string'
                  }
                },
                regions: {
                  type: 'array',
                  description: 'AWS/Azure regions to apply mute rule to (optional)',
                  items: {
                    type: 'string'
                  }
                },
                schedule: {
                  type: 'object',
                  description: 'Schedule for when the mute rule is active (optional). If omitted, the rule is always active.',
                  properties: {
                    start: {
                      type: 'string',
                      description: 'Start time in ISO 8601 format (e.g., "2025-01-01T00:00:00Z")'
                    },
                    end: {
                      type: 'string',
                      description: 'End time in ISO 8601 format (e.g., "2025-01-01T23:59:59Z")'
                    },
                    timezone: {
                      type: 'string',
                      description: 'IANA Time Zone Database name (e.g., "UTC", "America/New_York")'
                    },
                    repeatIntervalDays: {
                      type: 'number',
                      description: 'Optional number of days for schedule repetition'
                    }
                  },
                  required: ['start', 'end', 'timezone']
                }
              },
              required: ['resourcePattern']
            }
          }
        ])
      };
    });

    server.setRequestHandler('tools/call', async (request) => {
      const { name, arguments: args } = request.params;

      const finalArgs = args || {};

      // Check if credentials are missing before attempting any tool call
      if (this.credentialsError) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: this.credentialsError
            }
          ]
        };
      }

      try {
        switch (name) {
          case 'create_aws_integration':
            return await this.handleCreateAWSIntegration(finalArgs);

          case 'create_azure_integration':
            return await this.handleCreateAzureIntegration(finalArgs);

          case 'list_integrations':
            return await this.handleListIntegrations(finalArgs);

          case 'update_aws_integration':
            return await this.handleUpdateAWSIntegration(finalArgs);

          case 'update_azure_integration':
            return await this.handleUpdateAzureIntegration(finalArgs);

          case 'enable_integration':
            return await this.handleEnableIntegration(finalArgs);

          case 'disable_integration':
            return await this.handleDisableIntegration(finalArgs);

          case 'delete_integration':
            return await this.handleDeleteIntegration(finalArgs);

          // Events
          case 'get_opened_events':
            return await this.handleGetOpenedEvents(finalArgs);

          case 'get_active_events':
            return await this.handleGetActiveEvents(finalArgs);

          case 'get_event_context':
            return await this.handleGetEventContext(finalArgs);

          case 'get_active_events_summary':
            return await this.handleGetActiveEventsSummary(finalArgs);

          // Projects
          case 'list_projects':
            return await this.handleListProjects(finalArgs);

          // Users
          case 'list_users':
            return await this.handleListUsers(finalArgs);

          case 'invite_users':
            return await this.handleInviteUsers(finalArgs);

          // Notifications
          case 'list_notifications':
            return await this.handleListNotifications(finalArgs);

          case 'create_email_notification':
            return await this.handleCreateEmailNotification(finalArgs);

          case 'create_pagerduty_notification':
            return await this.handleCreatePagerDutyNotification(finalArgs);

          case 'enable_notification':
            return await this.handleEnableNotification(finalArgs);

          case 'disable_notification':
            return await this.handleDisableNotification(finalArgs);

          case 'delete_notification':
            return await this.handleDeleteNotification(finalArgs);

          // Mute Rules
          case 'list_mute_rules':
            return await this.handleListMuteRules(finalArgs);

          case 'create_mute_rule':
            return await this.handleCreateMuteRule(finalArgs);

          case 'get_mute_regions':
            return await this.handleGetMuteRegions(finalArgs);

          // Additional Notification Types
          case 'create_opsgenie_notification':
            return await this.handleCreateOpsGenieNotification(finalArgs);

          case 'create_sns_notification':
            return await this.handleCreateSNSNotification(finalArgs);

          case 'create_victorops_notification':
            return await this.handleCreateVictorOpsNotification(finalArgs);

          case 'create_squadcast_notification':
            return await this.handleCreateSquadCastNotification(finalArgs);

          case 'create_servicenow_notification':
            return await this.handleCreateServiceNowNotification(finalArgs);

          // Update Notification Methods
          case 'update_email_notification':
            return await this.handleUpdateEmailNotification(finalArgs);

          case 'update_pagerduty_notification':
            return await this.handleUpdatePagerDutyNotification(finalArgs);

          case 'update_opsgenie_notification':
            return await this.handleUpdateOpsGenieNotification(finalArgs);

          case 'update_sns_notification':
            return await this.handleUpdateSNSNotification(finalArgs);

          case 'update_victorops_notification':
            return await this.handleUpdateVictorOpsNotification(finalArgs);

          case 'update_squadcast_notification':
            return await this.handleUpdateSquadCastNotification(finalArgs);

          case 'update_servicenow_notification':
            return await this.handleUpdateServiceNowNotification(finalArgs);

          // Metrics
          case 'get_metrics':
            return await this.handleGetMetrics(finalArgs);

          // Advanced Mute Rules
          case 'get_mute_monitors':
            return await this.handleGetMuteMonitors(finalArgs);

          case 'get_mute_resources':
            return await this.handleGetMuteResources(finalArgs);

          case 'delete_mute_rule':
            return await this.handleDeleteMuteRule(finalArgs);

          case 'mute_monitors_by_service':
            return await this.handleMuteMonitorsByService(finalArgs);

          case 'mute_resources_by_wildcard':
            return await this.handleMuteResourcesByWildcard(finalArgs);

          default:
            throw new ProtocolError(ProtocolErrorCode.MethodNotFound, `Unknown tool: ${name}`);
        }
      } catch (error: any) {
        if (error instanceof ProtocolError) {
          if (error.code === ProtocolErrorCode.MethodNotFound) {
            throw error;
          }
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }]
          };
        }

        const errorDetails = this.formatDetailedError(error, name, args);
        const status = error.status || (error.response && error.response.status);

        let label = error.config ? 'API error' : 'Tool error';
        if (status === 401) label = 'Authentication failed';
        else if (status === 403) label = 'Access forbidden';
        else if (status === 404) label = 'Resource not found';
        else if (status === 400) label = 'Bad request';
        else if (status === 429) label = 'Rate limit exceeded';
        else if (status >= 500) label = 'Server error';

        return {
          isError: true,
          content: [{ type: 'text', text: `${label}: ${errorDetails}` }]
        };
      }
    });
  }

  private getApiClient() {
    if (!this.apiClient || !this.accountId) {
      throw new Error('API client not initialized - credentials missing');
    }
    return { apiClient: this.apiClient, accountId: this.accountId };
  }

  private async handleCreateAWSIntegration(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, roleArn, externalId } = args;
    const integrationData: AWSIntegrationData = { name, roleArn, externalId };

    const result = await apiClient.createAWSIntegration(accountId, integrationData);

    return {
      content: [
        {
          type: 'text',
          text: `AWS integration created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Role ARN: ${roleArn}\n- External ID: ${externalId}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleCreateAzureIntegration(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, subscriptionId, tenantId, applicationId, secret } = args;
    const integrationData: AzureIntegrationData = { name, subscriptionId, tenantId, applicationId, secret };

    const result = await apiClient.createAzureIntegration(accountId, integrationData);

    return {
      content: [
        {
          type: 'text',
          text: `Azure integration created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Subscription ID: ${subscriptionId}\n- Tenant ID: ${tenantId}\n- Application ID: ${applicationId}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleListIntegrations(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    
    const integrations = await apiClient.listIntegrations(accountId);

    if (integrations.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No integrations found for this account.'
          }
        ]
      };
    }

    const integrationList = integrations.map(integration => {
      const status = integration.data.status;
      return `- ${integration.data.name} (${integration.inboundType})\n  ID: ${integration.id}\n  Enabled: ${integration.enabled}\n  Success: ${status.totalSuccess}, Errors: ${status.totalError}\n  Created: ${integration.created}`;
    }).join('\n\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${integrations.length} integration(s):\n\n${integrationList}`
        }
      ]
    };
  }

  private async handleUpdateAWSIntegration(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { inboundId, name, roleArn, externalId } = args;
    const integrationData: AWSIntegrationData = { name, roleArn, externalId };

    const result = await apiClient.updateAWSIntegration(accountId, inboundId, integrationData);

    return {
      content: [
        {
          type: 'text',
          text: `AWS integration updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Role ARN: ${roleArn}\n- External ID: ${externalId}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleUpdateAzureIntegration(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { inboundId, name, subscriptionId, tenantId, applicationId, secret } = args;
    const integrationData: AzureIntegrationData = { name, subscriptionId, tenantId, applicationId, secret };

    const result = await apiClient.updateAzureIntegration(accountId, inboundId, integrationData);

    return {
      content: [
        {
          type: 'text',
          text: `Azure integration updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Subscription ID: ${subscriptionId}\n- Tenant ID: ${tenantId}\n- Application ID: ${applicationId}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleEnableIntegration(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { inboundId } = args;
    await apiClient.enableIntegration(accountId, inboundId);

    return {
      content: [
        {
          type: 'text',
          text: `Integration ${inboundId} has been enabled successfully.`
        }
      ]
    };
  }

  private async handleDisableIntegration(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { inboundId } = args;
    await apiClient.disableIntegration(accountId, inboundId);

    return {
      content: [
        {
          type: 'text',
          text: `Integration ${inboundId} has been disabled successfully.`
        }
      ]
    };
  }

  private async handleDeleteIntegration(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { inboundId } = args;
    await apiClient.deleteIntegration(accountId, inboundId);

    return {
      content: [
        {
          type: 'text',
          text: `Integration ${inboundId} has been deleted successfully.`
        }
      ]
    };
  }

  // Events handlers
  private async handleGetOpenedEvents(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { start, end, project } = args;
    const events = await apiClient.getOpenedEvents(accountId, start, end, project);

    if (events.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `No events found between ${start} and ${end}${project ? ` for project ${project}` : ''}.`
          }
        ]
      };
    }

    const eventDetails = events.map(event => {
      const resourceInfo = this.formatResourceInfo(event.source);
      return `**${event.typeText}** (${event.severity})\n` +
             `📝 ${event.summaryText}\n` +
             `🕒 Opened: ${event.opened}\n` +
             `${resourceInfo}\n` +
             `🆔 Event ID: ${event.id}` +
             (event.muted ? '\n🔇 Muted' : '') +
             (event.hidden ? '\n👁️ Hidden' : '');
    }).join('\n\n---\n\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${events.length} events opened between ${start} and ${end}${project ? ` for project ${project}` : ''}:\n\n---\n\n${eventDetails}`
        }
      ]
    };
  }

  private async handleGetActiveEvents(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { project } = args;
    const events = await apiClient.getActiveEvents(accountId, project);

    if (events.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: `No active events found${project ? ` for project ${project}` : ''}.`
          }
        ]
      };
    }

    const eventDetails = events.map(event => {
      const resourceInfo = this.formatResourceInfo(event.source);
      return `**${event.typeText}** (${event.severity})\n` +
             `📝 ${event.summaryText}\n` +
             `🕒 Opened: ${event.opened}\n` +
             `${resourceInfo}\n` +
             `🆔 Event ID: ${event.id}` +
             (event.muted ? '\n🔇 Muted' : '') +
             (event.hidden ? '\n👁️ Hidden' : '');
    }).join('\n\n---\n\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${events.length} active events${project ? ` for project ${project}` : ''}:\n\n---\n\n${eventDetails}`
        }
      ]
    };
  }

  private async handleGetEventContext(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const eventId = args.event_id;
    const days = Number(args.days ?? 7);
    if (typeof eventId !== 'string' || eventId.trim() === '') {
      return { isError: true, content: [{ type: 'text', text: 'event_id is required. Get one from get_active_events or get_opened_events.' }] };
    }
    if (!Number.isInteger(days) || days < 1 || days > 90) {
      return {
        isError: true,
        content: [{ type: 'text', text: `days must be a whole number from 1 to 90, got ${JSON.stringify(args.days)}.` }]
      };
    }
    const end = new Date();
    const start = new Date(end.getTime() - days * 24 * 60 * 60 * 1000);

    const [active, opened, mutes] = await Promise.allSettled([
      apiClient.getActiveEvents(accountId),
      apiClient.getOpenedEvents(accountId, start.toISOString(), end.toISOString()),
      apiClient.listMuteRules(accountId),
    ]);
    if (active.status === 'rejected' && opened.status === 'rejected') {
      throw active.reason;
    }
    const event = (active.status === 'fulfilled' ? active.value : []).find((candidate) => candidate.id === eventId)
      ?? (opened.status === 'fulfilled' ? opened.value : []).find((candidate) => candidate.id === eventId);

    if (!event) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: `No event with ID ${eventId} was active or opened in the last ${days} days. Check the ID, or pass a larger days value.`
          }
        ]
      };
    }

    const arn = event.source?.ref?.arn;
    const failure = (result: PromiseRejectedResult) => String(result.reason?.message ?? result.reason);
    const related: Lookup<Event> = !arn
      ? { kind: 'skipped', reason: 'the event has no resource ARN.' }
      : opened.status === 'rejected'
        ? { kind: 'failed', reason: failure(opened) }
        : {
            kind: 'found',
            items: opened.value
              .filter((other) => other.id !== event.id && other.source?.ref?.arn === arn)
              .sort((a, b) => Date.parse(b.opened) - Date.parse(a.opened)),
          };
    const matchingMutes: Lookup<MuteRule> = !arn
      ? { kind: 'skipped', reason: 'the event has no resource ARN.' }
      : mutes.status === 'rejected'
        ? { kind: 'failed', reason: failure(mutes) }
        : { kind: 'found', items: mutes.value.filter((rule) => rule.resource?.arn === arn) };

    return {
      content: [{ type: 'text', text: formatEventContext(event, related, matchingMutes, days) }]
    };
  }


  private async handleGetActiveEventsSummary(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { project } = args;
    const summary = await apiClient.getActiveEventsSummary(accountId, project);

    return {
      content: [
        {
          type: 'text',
          text: `Event counts for the last 30 days${project ? ` for project ${project}` : ''}, with the days that had events:\n\n${formatEventCounts(summary)}`
        }
      ]
    };
  }

  // Projects handlers
  private async handleListProjects(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    
    const projects = await apiClient.listProjects(accountId);

    if (projects.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No projects found for this account.'
          }
        ]
      };
    }

    const projectList = projects.map(project => `- ${project.name} (ID: ${project.id})`).join('\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${projects.length} project(s):\n\n${projectList}`
        }
      ]
    };
  }

  // Users handlers
  private async handleListUsers(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    
    const result = await apiClient.listUsers(accountId);

    if (result.users.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No users found for this account.'
          }
        ]
      };
    }

    const userList = result.users.map(user => `- ${user.firstName} ${user.lastName} (${user.email}) - ${user.admin ? 'Admin' : 'User'}`).join('\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${result.users.length} user(s):\n\n${userList}`
        }
      ]
    };
  }

  private async handleInviteUsers(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { users } = args;
    await apiClient.inviteUsers(accountId, users as InviteUserData[]);

    const userList = users.map((user: InviteUserData) => `- ${user.email} (${user.admin ? 'Admin' : 'User'})`).join('\n');

    return {
      content: [
        {
          type: 'text',
          text: `Successfully invited ${users.length} user(s) to account ${accountId}:\n\n${userList}\n\nUsers will receive email invitations to set up their accounts.`
        }
      ]
    };
  }

  // Notifications handlers
  private async handleListNotifications(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    
    const notifications = await apiClient.listNotifications(accountId);

    if (notifications.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No notification integrations found for this account.'
          }
        ]
      };
    }

    const notificationList = notifications.map(notification =>
      `- ${notification.outboundType} (ID: ${notification.id})\n  Enabled: ${notification.enabled}\n  Success: ${notification.data.status.totalSuccess}, Errors: ${notification.data.status.totalError}`
    ).join('\n\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${notifications.length} notification integration(s):\n\n${notificationList}`
        }
      ]
    };
  }

  private async handleCreateEmailNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { email, severities } = args;
    const data: EmailNotificationData = {
      email,
      severities: { all: severities }
    };

    const result = await apiClient.createEmailNotification(accountId, data);

    return {
      content: [
        {
          type: 'text',
          text: `Email notification created successfully!\n\nDetails:\n- ID: ${result.id}\n- Email: ${email}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleCreatePagerDutyNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, account, serviceName, serviceSecret, severities } = args;
    const data: PagerDutyNotificationData = {
      name,
      account,
      serviceName,
      serviceSecret,
      severities: { all: severities }
    };

    const result = await apiClient.createPagerDutyNotification(accountId, data);

    return {
      content: [
        {
          type: 'text',
          text: `PagerDuty notification created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Account: ${account}\n- Service: ${serviceName}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleEnableNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId } = args;
    await apiClient.enableNotification(accountId, outboundId);

    return {
      content: [
        {
          type: 'text',
          text: `Notification ${outboundId} has been enabled successfully.`
        }
      ]
    };
  }

  private async handleDisableNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId } = args;
    await apiClient.disableNotification(accountId, outboundId);

    return {
      content: [
        {
          type: 'text',
          text: `Notification ${outboundId} has been disabled successfully.`
        }
      ]
    };
  }

  private async handleDeleteNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId } = args;
    await apiClient.deleteNotification(accountId, outboundId);

    return {
      content: [
        {
          type: 'text',
          text: `Notification ${outboundId} has been deleted successfully.`
        }
      ]
    };
  }

  // Mute Rules handlers
  private async handleListMuteRules(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { includeInactive } = args;
    const muteRules = await apiClient.listMuteRules(accountId, includeInactive);

    if (muteRules.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No mute rules found for this account.'
          }
        ]
      };
    }

    const rulesList = muteRules.map(rule => {
      let scheduleInfo = '';
      if (rule.schedule) {
        scheduleInfo = `\n  Schedule: ${rule.schedule.start} to ${rule.schedule.end} (${rule.schedule.timezone})`;
        if (rule.schedule.repeatIntervalDays) {
          scheduleInfo += `\n  Repeats every: ${rule.schedule.repeatIntervalDays} days`;
        }
      } else {
        scheduleInfo = '\n  Schedule: Always active';
      }
      return `- Rule ID: ${rule.id}\n  Hide: ${rule.hide}\n  Active: ${rule.active}\n  Resource: ${(rule.resource && rule.resource.arn) ? rule.resource.arn : 'All resources'}\n  Projects: ${rule.projects ? rule.projects.length : 0}\n  Regions: ${rule.regions ? rule.regions.length : 0}${scheduleInfo}`;
    }).join('\n\n');

    return {
      content: [
        {
          type: 'text',
          text: `Found ${muteRules.length} mute rule(s):\n\n${rulesList}`
        }
      ]
    };
  }

  private async handleCreateMuteRule(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { hide, resource, projects, regions, schedule } = args;
    const data: CreateMuteRuleData = {
      hide,
      resource,
      projects,
      regions,
      schedule
    };

    await apiClient.createMuteRule(accountId, data);

    let scheduleInfo = '';
    if (schedule) {
      scheduleInfo = `\n- Schedule: ${schedule.start} to ${schedule.end} (${schedule.timezone})`;
      if (schedule.repeatIntervalDays) {
        scheduleInfo += `\n- Repeats every: ${schedule.repeatIntervalDays} days`;
      }
    } else {
      scheduleInfo = '\n- Schedule: Always active';
    }

    return {
      content: [
        {
          type: 'text',
          text: `Mute rule created successfully!\n\nDetails:\n- Hide events: ${hide}\n- Resource: ${(resource && resource.arn) ? resource.arn : 'All resources'}\n- Projects: ${projects ? projects.length : 0}\n- Regions: ${regions ? regions.length : 0}${scheduleInfo}`
        }
      ]
    };
  }

  private async handleGetMuteRegions(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    
    const regions = await apiClient.getMuteRegions(accountId);

    return {
      content: [
        {
          type: 'text',
          text: `Available regions for mute rules:\n\n**AWS Regions:**\n${regions.awsRegions.join(', ')}\n\n**Azure Regions:**\n${regions.azureRegions.join(', ')}`
        }
      ]
    };
  }

  // Additional Notification handlers
  private async handleCreateOpsGenieNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, apikey, severities } = args;
    const data: OpsGenieNotificationData = {
      name,
      apikey,
      severities: { all: severities }
    };

    const result = await apiClient.createOpsGenieNotification(accountId, data);

    return {
      content: [
        {
          type: 'text',
          text: `OpsGenie notification created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleCreateSNSNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, topicArn, accessKeyId, secretAccessKey, sendResolve, sendJson, severities } = args;
    const data: SNSNotificationData = {
      name,
      topicArn,
      accessKeyId,
      secretAccessKey,
      sendResolve,
      sendJson,
      severities: { all: severities }
    };

    const result = await apiClient.createSNSNotification(accountId, data);

    return {
      content: [
        {
          type: 'text',
          text: `AWS SNS notification created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Topic ARN: ${topicArn}\n- Send Resolve: ${sendResolve}\n- Send JSON: ${sendJson}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleCreateVictorOpsNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, integrationId, routingKey, severities } = args;
    const data: VictorOpsNotificationData = {
      name,
      integrationId,
      routingKey,
      severities: { all: severities }
    };

    const result = await apiClient.createVictorOpsNotification(accountId, data);

    return {
      content: [
        {
          type: 'text',
          text: `VictorOps notification created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Integration ID: ${integrationId}\n- Routing Key: ${routingKey}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleCreateSquadCastNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, sourceInstance, severities } = args;
    const data: SquadCastNotificationData = {
      name,
      sourceInstance,
      severities: { all: severities }
    };

    const result = await apiClient.createSquadCastNotification(accountId, data);

    return {
      content: [
        {
          type: 'text',
          text: `SquadCast notification created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Source Instance: ${sourceInstance}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  private async handleCreateServiceNowNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { name, instanceName, username, password, sourceInstance, severities } = args;
    const data: ServiceNowNotificationData = {
      name,
      credentials: {
        instanceName,
        username,
        password
      },
      sourceInstance,
      severities: { all: severities }
    };

    const result = await apiClient.createServiceNowNotification(accountId, data);

    return {
      content: [
        {
          type: 'text',
          text: `ServiceNow notification created successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Instance: ${instanceName}\n- Username: ${username}\n- Source Instance: ${sourceInstance}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}\n- Created: ${result.created}`
        }
      ]
    };
  }

  // Update Notification handlers
  private async handleUpdateEmailNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId, email, severities } = args;
    const data: EmailNotificationData = {
      email,
      severities: { all: severities }
    };

    const result = await apiClient.updateEmailNotification(accountId, outboundId, data);

    return {
      content: [
        {
          type: 'text',
          text: `Email notification updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Email: ${email}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleUpdatePagerDutyNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId, name, account, serviceName, serviceSecret, severities } = args;
    const data: PagerDutyNotificationData = {
      name,
      account,
      serviceName,
      serviceSecret,
      severities: { all: severities }
    };

    const result = await apiClient.updatePagerDutyNotification(accountId, outboundId, data);

    return {
      content: [
        {
          type: 'text',
          text: `PagerDuty notification updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Account: ${account}\n- Service: ${serviceName}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleUpdateOpsGenieNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId, name, apikey, severities } = args;
    const data: OpsGenieNotificationData = {
      name,
      apikey,
      severities: { all: severities }
    };

    const result = await apiClient.updateOpsGenieNotification(accountId, outboundId, data);

    return {
      content: [
        {
          type: 'text',
          text: `OpsGenie notification updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleUpdateSNSNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId, name, topicArn, accessKeyId, secretAccessKey, sendResolve, sendJson, severities } = args;
    const data: SNSNotificationData = {
      name,
      topicArn,
      accessKeyId,
      secretAccessKey,
      sendResolve,
      sendJson,
      severities: { all: severities }
    };

    const result = await apiClient.updateSNSNotification(accountId, outboundId, data);

    return {
      content: [
        {
          type: 'text',
          text: `AWS SNS notification updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Topic ARN: ${topicArn}\n- Send Resolve: ${sendResolve}\n- Send JSON: ${sendJson}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleUpdateVictorOpsNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId, name, integrationId, routingKey, severities } = args;
    const data: VictorOpsNotificationData = {
      name,
      integrationId,
      routingKey,
      severities: { all: severities }
    };

    const result = await apiClient.updateVictorOpsNotification(accountId, outboundId, data);

    return {
      content: [
        {
          type: 'text',
          text: `VictorOps notification updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Integration ID: ${integrationId}\n- Routing Key: ${routingKey}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleUpdateSquadCastNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId, name, sourceInstance, severities } = args;
    const data: SquadCastNotificationData = {
      name,
      sourceInstance,
      severities: { all: severities }
    };

    const result = await apiClient.updateSquadCastNotification(accountId, outboundId, data);

    return {
      content: [
        {
          type: 'text',
          text: `SquadCast notification updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Source Instance: ${sourceInstance}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  private async handleUpdateServiceNowNotification(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { outboundId, name, instanceName, username, password, sourceInstance, severities } = args;
    const data: ServiceNowNotificationData = {
      name,
      credentials: {
        instanceName,
        username,
        password
      },
      sourceInstance,
      severities: { all: severities }
    };

    const result = await apiClient.updateServiceNowNotification(accountId, outboundId, data);

    return {
      content: [
        {
          type: 'text',
          text: `ServiceNow notification updated successfully!\n\nDetails:\n- ID: ${result.id}\n- Name: ${name}\n- Instance: ${instanceName}\n- Username: ${username}\n- Source Instance: ${sourceInstance}\n- Severities: ${severities.join(', ')}\n- Enabled: ${result.enabled}`
        }
      ]
    };
  }

  // Metrics handler
  private async handleGetMetrics(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { agg, start, end, include_points } = args;
    const metrics: string[] = [args.metrics].flat();
    const groups: string[] = args.groups === undefined ? [] : [args.groups].flat();
    const query: MetricsQuery = {
      accountId: accountId,
      metrics,
      agg,
      start,
      end,
      groups
    };

    const result = await apiClient.getMetrics(query);
    const summaries = new Map(result.map((graph) => [graph.metric, summarizeGraph(graph)]));
    const withData = new Set([...summaries].filter(([, list]) => list.length > 0).map(([metric]) => metric));
    const missing = metrics.filter((metric) => !withData.has(metric));
    const sections = [
      `Metrics from ${start} to ${end}${groups.length > 0 ? `, grouped by ${groups.join(', ')}` : ''}:`,
      ...result.filter((graph) => withData.has(graph.metric)).map((graph) => formatMetricGraph(graph, summaries.get(graph.metric) ?? [], agg)),
    ];
    if (missing.length > 0) {
      sections.push(`No data returned for: ${missing.join(', ')}. The metric name or a group label may be wrong, or the metric had no data in this range.`);
    }
    if (include_points) {
      sections.push(`Raw points:\n${JSON.stringify(result, null, 2)}`);
    }

    return {
      content: [
        {
          type: 'text',
          text: sections.join('\n\n')
        }
      ]
    };
  }

  // Advanced Mute Rule handlers
  private async handleGetMuteMonitors(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    
    const result = await apiClient.getMuteMonitors(accountId);

    const monitorsList = Object.entries(result.monitors)
      .map(([service, monitors]) => `**${service}:**\n  ${monitors.join(', ')}`)
      .join('\n\n');

    return {
      content: [
        {
          type: 'text',
          text: `Available monitors for mute rules:\n\n${monitorsList}`
        }
      ]
    };
  }

  private async handleGetMuteResources(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { page, pageSize } = args;
    const result = await apiClient.getMuteResources(accountId, page, pageSize);

    if (result.resources.length === 0) {
      return {
        content: [
          {
            type: 'text',
            text: 'No resources found for mute rules.'
          }
        ]
      };
    }

    const resourceList = result.resources.map(resource =>
      `- ${resource.arn} (${resource.refType})`
    ).join('\n');

    return {
      content: [
        {
          type: 'text',
          text: `Available resources for mute rules${page ? ` (Page ${page})` : ''}:\n\n${resourceList}`
        }
      ]
    };
  }

  private async handleDeleteMuteRule(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { muteId } = args;
    await apiClient.deleteMuteRule(accountId, muteId);

    return {
      content: [
        {
          type: 'text',
          text: `Mute rule ${muteId} has been deleted successfully.`
        }
      ]
    };
  }

  private async handleMuteMonitorsByService(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { serviceName, monitorNames, hide = false, projects, regions, schedule } = args;

    // First, get available monitors to validate the service name and get monitor names
    const availableMonitorsResponse = await apiClient.getMuteMonitors(accountId);
    const availableMonitors = availableMonitorsResponse.monitors;

    // Find the service in the available monitors (case-insensitive)
    const serviceKey = Object.keys(availableMonitors).find(
      key => key.toLowerCase() === serviceName.toLowerCase()
    );

    if (!serviceKey) {
      const availableServices = Object.keys(availableMonitors).join(', ');
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Service "${serviceName}" not found. Available services: ${availableServices}`
      );
    }

    // Use provided monitor names or get all monitors for the service
    const monitorsToMute = monitorNames && monitorNames.length > 0
      ? monitorNames
      : availableMonitors[serviceKey];

    // Validate that all specified monitors exist for this service
    if (monitorNames && monitorNames.length > 0) {
      const invalidMonitors = monitorNames.filter(
        (monitor: string) => !availableMonitors[serviceKey].includes(monitor)
      );
      if (invalidMonitors.length > 0) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidParams,
          `Invalid monitors for service "${serviceKey}": ${invalidMonitors.join(', ')}. ` +
          `Available monitors: ${availableMonitors[serviceKey].join(', ')}`
        );
      }
    }

    // Create the mute rule data
    const muteRuleData: CreateMuteRuleData = {
      hide,
      monitors: {
        [serviceKey]: monitorsToMute
      },
      projects,
      regions,
      schedule
    };

    await apiClient.createMuteRule(accountId, muteRuleData);

    let scheduleInfo = '';
    if (schedule) {
      scheduleInfo = `\n- Schedule: ${schedule.start} to ${schedule.end} (${schedule.timezone})`;
      if (schedule.repeatIntervalDays) {
        scheduleInfo += `\n- Repeats every: ${schedule.repeatIntervalDays} days`;
      }
    } else {
      scheduleInfo = '\n- Schedule: Always active';
    }

    return {
      content: [
        {
          type: 'text',
          text: `Mute rule created successfully for ${serviceKey} service!\n\n` +
                `Details:\n` +
                `- Service: ${serviceKey}\n` +
                `- Monitors muted: ${monitorsToMute.join(', ')}\n` +
                `- Hide events: ${hide}\n` +
                `- Projects: ${projects ? projects.length : 0}\n` +
                `- Regions: ${regions ? regions.length : 0}${scheduleInfo}\n\n` +
                `${hide ? 'Events will be completely hidden.' : 'Events will be shown but muted.'}`
        }
      ]
    };
  }

  private async handleMuteResourcesByWildcard(args: any): Promise<CallToolResult> {
    const { apiClient, accountId } = this.getApiClient();
    const { resourcePattern, serviceType, hide = false, projects, regions, schedule } = args;

    // Get available resources to find matches
    const resourcesResponse = await apiClient.getMuteResources(accountId);
    const allResources = resourcesResponse.resources;

    if (!allResources || allResources.length === 0) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        'No resources found in the account to apply wildcard pattern to.'
      );
    }

    // Convert wildcard pattern to regex
    const wildcardToRegex = (pattern: string): RegExp => {
      const escapedPattern = pattern
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&') // Escape special regex chars except *
        .replace(/\*/g, '.*'); // Replace * with .*
      return new RegExp(`^${escapedPattern}$`, 'i'); // Case insensitive
    };

    const patternRegex = wildcardToRegex(resourcePattern);

    // Filter resources by wildcard pattern and optional service type
    const matchingResources = allResources.filter(resource => {
      // Check if resource ARN matches the pattern
      const resourceName = resource.arn || '';
      const nameMatches = patternRegex.test(resourceName);

      // If service type is specified, also filter by it
      if (serviceType) {
        // Extract service type from ARN (e.g., arn:aws:sqs:... -> sqs)
        const arnParts = resource.arn.split(':');
        const resourceServiceType = arnParts.length > 2 ? arnParts[2].toLowerCase() : '';
        const targetServiceType = serviceType.toLowerCase();
        return nameMatches && resourceServiceType === targetServiceType;
      }

      return nameMatches;
    });

    if (matchingResources.length === 0) {
      const serviceFilter = serviceType ? ` and service type "${serviceType}"` : '';
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `No resources found matching pattern "${resourcePattern}"${serviceFilter}. ` +
        `Total resources available: ${allResources.length}`
      );
    }

    // Create individual mute rules for each matching resource
    const muteResults = [];

    for (const resource of matchingResources) {
      if (resource.arn) {
        const muteRuleData: CreateMuteRuleData = {
          hide,
          resource: { arn: resource.arn, refType: resource.refType },
          projects,
          regions,
          schedule
        };

        try {
          await apiClient.createMuteRule(accountId, muteRuleData);
          muteResults.push(`✅ ${resource.arn}`);
        } catch (error: any) {
          muteResults.push(`❌ ${resource.arn} (Error: ${error.message})`);
        }
      }
    }

    const successCount = muteResults.filter(result => result.startsWith('✅')).length;
    const failureCount = muteResults.filter(result => result.startsWith('❌')).length;

    let scheduleInfo = '';
    if (schedule) {
      scheduleInfo = `**Schedule:** ${schedule.start} to ${schedule.end} (${schedule.timezone})\n`;
      if (schedule.repeatIntervalDays) {
        scheduleInfo += `**Repeats every:** ${schedule.repeatIntervalDays} days\n`;
      }
    } else {
      scheduleInfo = '**Schedule:** Always active\n';
    }

    return {
      content: [
        {
          type: 'text',
          text: `Wildcard mute rules created!\n\n` +
                `**Pattern:** ${resourcePattern}\n` +
                `**Service Filter:** ${serviceType || 'All services'}\n` +
                `**Matched Resources:** ${matchingResources.length}\n` +
                `**Successfully Muted:** ${successCount}\n` +
                `**Failed:** ${failureCount}\n` +
                `**Hide Events:** ${hide}\n` +
                `**Projects:** ${projects ? projects.length : 0}\n` +
                `**Regions:** ${regions ? regions.length : 0}\n` +
                scheduleInfo +
                `\n**Results:**\n${muteResults.join('\n')}\n\n` +
                `${hide ? 'Events will be completely hidden.' : 'Events will be shown but muted.'}`
        }
      ]
    };
  }

  async run(): Promise<void> {
    const handle = serveStdio(() => this.createServer(), {
      onerror: (error) => console.error('[MCP Error]', error)
    });
    process.on('SIGINT', async () => {
      await handle.close();
      process.exit(0);
    });
    console.error('Bluematador MCP server running on stdio');
  }

  async connect(transport: any): Promise<void> {
    await this.createServer().connect(transport);
  }
}

// Only run if this is the main module
if (import.meta.url === `file://${process.argv[1]}`) {
  const server = new BluematadorMCPServer();
  server.run().catch(console.error);
}

export { BluematadorMCPServer };