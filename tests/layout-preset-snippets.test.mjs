import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPresetPaneDrafts,
  createUserPreset,
  resolvePresetLaunch,
  sanitizePaneForPersistence,
  sanitizePopoutsForPersistence,
  sanitizePresetCwd,
  sanitizePresetPane,
  sanitizeTabsForPersistence,
  updateUserPreset,
} from '../src/lib/layoutPresets.ts';
import {
  encodeStartupCommand,
  extractSnippetPlaceholders,
  substituteSnippetPlaceholders,
} from '../src/lib/snippetCommand.ts';
import { leaf, splitLeaf } from '../src/lib/splitTree.ts';

const LOCAL_HOST = {
  id: '__local__',
  label: 'Local Terminal',
  hostname: 'localhost',
  port: 0,
  username: 'local',
  authMethod: 'agent',
  tags: ['local'],
  hasSecret: true,
  os: 'linux',
};

const PROD_HOST = {
  id: 'host-prod',
  label: 'Prod Web',
  hostname: '10.0.0.5',
  port: 22,
  username: 'deploy',
  authMethod: 'key',
  tags: [],
  hasSecret: true,
  color: '#38bdf8',
  os: 'ubuntu',
};

const hostMap = new Map([
  [LOCAL_HOST.id, LOCAL_HOST],
  [PROD_HOST.id, PROD_HOST],
]);

const snippets = [
  { id: 'snip-opencode', name: 'OpenCode', command: 'opencode', tags: [] },
  { id: 'snip-btop', name: 'btop', command: 'btop', tags: [] },
  { id: 'snip-lazygit', name: 'Lazygit', command: 'lazygit', tags: [] },
  {
    id: 'snip-logs',
    name: 'Service Logs',
    command: 'journalctl -u {{service}} -n {{lines}} -f',
    tags: [],
  },
];
const snippetMap = new Map(snippets.map((s) => [s.id, s]));

test('sanitizePresetPane never copies vault snippet command bodies into localStorage presets', () => {
  const sanitized = sanitizePresetPane(
    {
      hostId: LOCAL_HOST.id,
      isLocal: true,
      snippetId: 'snip-opencode',
      snippetName: 'Old Name',
      startupCommand: 'SECRET_TOKEN=abc opencode',
      initialCwd: '  ~/projects/my-app  ',
    },
    hostMap,
    snippetMap,
  );

  assert.equal(sanitized.snippetId, 'snip-opencode');
  assert.equal(sanitized.snippetName, 'OpenCode');
  assert.equal(sanitized.startupCommand, undefined);
  assert.equal(sanitized.initialCwd, '~/projects/my-app');
});

test('sanitizePresetPane preserves ad-hoc startupCommand when no snippetId is set and rejects control chars in cwd', () => {
  const sanitized = sanitizePresetPane(
    {
      hostId: PROD_HOST.id,
      isLocal: false,
      startupCommand: '  htop  ',
      initialCwd: '/srv/app\nrm -rf /',
    },
    hostMap,
    snippetMap,
  );

  assert.equal(sanitized.snippetId, undefined);
  assert.equal(sanitized.startupCommand, 'htop');
  assert.equal(sanitized.initialCwd, undefined);
  assert.equal(sanitizePresetCwd('/srv/app'), '/srv/app');
  assert.equal(sanitizePresetCwd('   '), undefined);
});

test('createUserPreset captures snippetId, initialCwd, and visual order for dev cockpit layouts', () => {
  const p1 = {
    id: 'p1',
    hostId: LOCAL_HOST.id,
    isLocal: true,
    snippetId: 'snip-opencode',
    snippetName: 'OpenCode',
    startupCommand: 'opencode',
    initialCwd: '/home/dev/repo',
  };
  const p2 = {
    id: 'p2',
    hostId: LOCAL_HOST.id,
    isLocal: true,
    snippetId: 'snip-btop',
    snippetName: 'btop',
  };
  const p3 = {
    id: 'p3',
    hostId: PROD_HOST.id,
    isLocal: false,
    startupCommand: 'tail -f /var/log/syslog',
    initialCwd: '/var/log',
  };

  let tree = leaf('p1');
  tree = splitLeaf(tree, 'p1', 'p2', 'right');
  tree = splitLeaf(tree, 'p2', 'p3', 'down');

  const liveCwds = new Map([
    ['p1', '/home/dev/repo-live'],
    ['p3', '/var/log/nginx'],
  ]);

  const preset = createUserPreset('Morning Dev', tree, [p1, p2, p3], hostMap, undefined, 'Dev Cockpit', {
    liveCwds,
    snippetMap,
  });

  assert.equal(preset.name, 'Morning Dev');
  assert.equal(preset.tabName, 'Dev Cockpit');
  assert.equal(preset.layout, 'custom');
  assert.equal(preset.panes.length, 3);
  // Pane 1: vault snippet reference only, no raw command copied; live cwd preferred over stale initialCwd.
  assert.equal(preset.panes[0].snippetId, 'snip-opencode');
  assert.equal(preset.panes[0].snippetName, 'OpenCode');
  assert.equal(preset.panes[0].startupCommand, undefined);
  assert.equal(preset.panes[0].initialCwd, '/home/dev/repo-live');
  // Pane 2: vault snippet without cwd.
  assert.equal(preset.panes[1].snippetId, 'snip-btop');
  assert.equal(preset.panes[1].startupCommand, undefined);
  // Pane 3: ad-hoc command kept, live cwd captured.
  assert.equal(preset.panes[2].hostId, PROD_HOST.id);
  assert.equal(preset.panes[2].startupCommand, 'tail -f /var/log/syslog');
  assert.equal(preset.panes[2].initialCwd, '/var/log/nginx');
});

test('createUserPreset supports 1-pane snippet launcher presets and updateUserPreset edits in place', () => {
  const p1 = {
    id: 'only',
    hostId: LOCAL_HOST.id,
    isLocal: true,
    snippetId: 'snip-lazygit',
    snippetName: 'Lazygit',
    initialCwd: '~/work/app',
  };
  const tree = leaf('only');
  const drafts = buildPresetPaneDrafts(tree, [p1], hostMap, { snippetMap });
  assert.equal(drafts.panes.length, 1);
  assert.equal(drafts.panes[0].snippetId, 'snip-lazygit');

  const preset = createUserPreset('Git App', tree, [p1], hostMap, undefined, '', { snippetMap });
  assert.equal(preset.layout, 'single');
  assert.match(preset.description ?? '', /^1 pane /);

  const edited = updateUserPreset(
    preset,
    {
      name: 'Prod Monitor',
      tabName: 'Monitor',
      panes: [
        {
          hostId: PROD_HOST.id,
          isLocal: false,
          snippetId: 'snip-btop',
          startupCommand: 'should-be-stripped',
          initialCwd: '/srv/prod',
        },
      ],
    },
    hostMap,
    snippetMap,
  );

  assert.equal(edited.id, preset.id);
  assert.equal(edited.createdAt, preset.createdAt);
  assert.equal(edited.name, 'Prod Monitor');
  assert.equal(edited.tabName, 'Monitor');
  assert.equal(edited.panes[0].hostId, PROD_HOST.id);
  assert.equal(edited.panes[0].snippetId, 'snip-btop');
  assert.equal(edited.panes[0].snippetName, 'btop');
  assert.equal(edited.panes[0].startupCommand, undefined);
  assert.equal(edited.panes[0].initialCwd, '/srv/prod');
});

test('resolvePresetLaunch resolves live vault snippets, detects missing snippets, and prompts only for unfilled vars', () => {
  const preset = {
    id: 'preset-1',
    name: 'Ops',
    createdAt: 1,
    layout: 'custom',
    panes: [
      { hostId: LOCAL_HOST.id, isLocal: true, snippetId: 'snip-opencode', initialCwd: '~/repo' },
      { hostId: PROD_HOST.id, isLocal: false, snippetId: 'snip-logs' },
      { hostId: LOCAL_HOST.id, isLocal: true, snippetId: 'snip-deleted', snippetName: 'Old Tool' },
      { hostId: LOCAL_HOST.id, isLocal: true, startupCommand: 'echo {{target}}' },
    ],
  };

  // First pass: only `service` is saved; `lines` and custom `target` are missing.
  const first = resolvePresetLaunch(preset, snippets, { 'snip-logs': { service: 'nginx' } });
  assert.equal(first.panes[0].startupCommand, 'opencode');
  assert.equal(first.panes[0].initialCwd, '~/repo');
  assert.equal(first.panes[2].missingSnippet, true);
  assert.equal(first.panes[2].startupCommand, undefined);
  assert.deepEqual(first.missingSnippets, [
    { paneLabel: 'Local Terminal', snippetId: 'snip-deleted', snippetName: 'Old Tool' },
  ]);
  assert.deepEqual(
    first.requiredVars.map((v) => `${v.scopeId}:${v.key}:${v.isSnippet}`),
    ['snip-logs:lines:true', 'custom:pane:3:target:false'],
  );
  assert.deepEqual(first.usedSnippetIds, ['snip-opencode', 'snip-logs']);

  // Second pass with provided values + updated snippet body in vault: picks up live edit automatically!
  const updatedSnippets = snippets.map((s) =>
    s.id === 'snip-opencode' ? { ...s, command: 'opencode --model fast' } : s,
  );
  const second = resolvePresetLaunch(
    preset,
    updatedSnippets,
    { 'snip-logs': { service: 'nginx' } },
    { 'snip-logs': { lines: '100' }, 'custom:pane:3': { target: 'world' } },
  );
  assert.equal(second.requiredVars.length, 0);
  assert.equal(second.panes[0].startupCommand, 'opencode --model fast');
  assert.equal(second.panes[1].startupCommand, 'journalctl -u nginx -n 100 -f');
  assert.equal(second.panes[3].startupCommand, 'echo world');

  // Explicitly submitting an empty string in PresetVarsModal must NOT re-prompt in a loop.
  const withExplicitBlank = resolvePresetLaunch(
    preset,
    snippets,
    { 'snip-logs': { service: 'nginx' } },
    { 'snip-logs': { lines: '' }, 'custom:pane:3': { target: '' } },
  );
  assert.equal(withExplicitBlank.requiredVars.length, 0);
  assert.equal(withExplicitBlank.panes[1].startupCommand, 'journalctl -u nginx -n  -f');
  assert.equal(withExplicitBlank.panes[3].startupCommand, 'echo');
});

test('workspace persistence strips one-shot startupCommand while preserving snippet metadata', () => {
  const pane = {
    id: 'p1',
    hostId: LOCAL_HOST.id,
    isLocal: true,
    snippetId: 'snip-btop',
    snippetName: 'btop',
    startupCommand: 'btop',
    initialCwd: '~/work',
  };
  const cleanPane = sanitizePaneForPersistence(pane);
  assert.equal(cleanPane.startupCommand, undefined);
  assert.equal(cleanPane.snippetId, 'snip-btop');
  assert.equal(cleanPane.snippetName, 'btop');
  assert.equal(cleanPane.initialCwd, '~/work');

  const tabs = sanitizeTabsForPersistence([
    { id: 't1', title: 'Dev', panes: [pane], activePaneId: 'p1' },
  ]);
  assert.equal(tabs[0].panes[0].startupCommand, undefined);
  assert.equal(tabs[0].panes[0].snippetId, 'snip-btop');

  const popouts = sanitizePopoutsForPersistence([
    { pane, originTabId: 't1', title: 'Dev — Local' },
  ]);
  assert.equal(popouts[0].pane.startupCommand, undefined);
  assert.equal(popouts[0].pane.snippetName, 'btop');
});

test('encodeStartupCommand and snippet placeholder helpers format multiline commands cleanly', () => {
  assert.equal(encodeStartupCommand('   ', true), null);
  assert.equal(encodeStartupCommand('btop', true), 'btop\r');
  assert.equal(
    encodeStartupCommand('docker compose \\\n  up -d', true),
    'docker compose up -d\r',
  );
  assert.equal(
    encodeStartupCommand('cd /app\nlazygit', true),
    '\x1b[200~cd /app\rlazygit\x1b[201~\r',
  );
  assert.equal(
    encodeStartupCommand('cd /app\nlazygit', false),
    'cd /app\rlazygit\r',
  );

  assert.deepEqual(
    extractSnippetPlaceholders('ssh {{ user }}@{{host}} -p {{port}} # {{host}}'),
    ['user', 'host', 'port'],
  );
  assert.equal(
    substituteSnippetPlaceholders('echo {{a}} {{ b }} {{a}}', { a: 'hi', b: 'there' }),
    'echo hi there hi',
  );
});
