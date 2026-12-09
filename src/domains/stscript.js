// Stagehand: SillyTavern slash commands. The escape hatch for anything the dedicated tools do not cover.
// Slash commands change things Stagehand cannot snapshot, so this tool is marked irreversible and always asks.

import { defineTool, RISK, ToolError } from '../core/agent.js';
import { truncateText } from '../core/util.js';
import { ctx } from '../host/st.js';

const stripHtml = (s) => String(s ?? '').replace(/<[^>]*>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

export function slashDomain() {
    const tools = [
        defineTool({
            name: 'list_slash_commands',
            description: 'Search SillyTavern\'s slash commands by name or help text. Returns name, aliases and a short description.',
            parameters: { type: 'object', additionalProperties: false, properties: { query: { type: 'string', description: 'Part of a command name or description.' }, limit: { type: 'integer', minimum: 1, maximum: 60, default: 25 } } },
            run: async ({ query, limit }) => {
                const parser = ctx().SlashCommandParser;
                const cmds = parser?.commands;
                if (!cmds) throw new ToolError('This SillyTavern does not expose its slash command list.');
                const q = String(query ?? '').toLowerCase();
                const seen = new Set();
                const out = [];
                for (const cmd of Object.values(cmds)) {
                    if (seen.has(cmd)) continue;
                    seen.add(cmd);
                    const help = stripHtml(cmd.helpString);
                    const aliases = cmd.aliases ?? [];
                    if (q && !`${cmd.name} ${aliases.join(' ')} ${help}`.toLowerCase().includes(q)) continue;
                    const byName = !q || `${cmd.name} ${aliases.join(' ')}`.toLowerCase().includes(q);
                    out.push({ name: cmd.name, aliases: aliases.length ? aliases : undefined, help: truncateText(help, 220).text, byName });
                }
                out.sort((a, b) => Number(b.byName) - Number(a.byName)); // name matches first, then description matches
                return { commands: out.slice(0, limit).map(({ byName, ...c }) => c) };
            },
        }),

        defineTool({
            name: 'run_slash_command',
            description: 'Run a SillyTavern slash command or STscript line, e.g. "/sys hello". It cannot be undone by Stagehand and always asks the user first. Prefer the dedicated tools when one exists.',
            risk: RISK.DESTRUCTIVE,
            irreversible: true,
            parameters: { type: 'object', additionalProperties: false, required: ['command'], properties: { command: { type: 'string', minLength: 1, description: 'The full command including the leading slash.' } } },
            summarize: (a) => `Run ${truncateText(a.command, 120).text}`,
            touches: () => [],
            run: async ({ command }) => {
                if (!command.trim().startsWith('/')) throw new ToolError('A slash command must start with "/".');
                const res = await ctx().executeSlashCommandsWithOptions(command, { handleParserErrors: false, handleExecutionErrors: false, source: 'stagehand' });
                if (res?.isError) throw new ToolError(`The command failed: ${res.errorMessage ?? 'unknown error'}`);
                return { output: truncateText(String(res?.pipe ?? ''), 6000).text };
            },
        }),
    ];
    return { resources: {}, tools };
}
