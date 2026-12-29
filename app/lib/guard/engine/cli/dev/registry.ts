/**
 * The one table of dev readers. Modules register into it; runner readers
 * (npx, uv run, bundle exec) look the inner tool up in it.
 */
import type { CliReader, Effect } from '../../types';
import { safe, toolName } from './util';

export const registry: Record<string, CliReader> = Object.create(null) as Record<string, CliReader>;

export function register(names: readonly string[], reader: CliReader): void {
  for (const n of names) registry[n] = safe(n, reader);
}

/** Package names that are run under another binary name. */
const BIN_ALIAS: Record<string, string> = {
  '@angular/cli': 'ng', '@biomejs/biome': 'biome', '@playwright/test': 'playwright', '@nestjs/cli': 'nest',
  '@vue/cli': 'vue', '@ionic/cli': 'ionic', '@expo/cli': 'expo', '@redocly/cli': 'redocly', '@changesets/cli': 'changeset',
  '@sveltejs/kit': 'svelte-kit', '@tailwindcss/cli': 'tailwindcss', '@storybook/cli': 'storybook', '@lhci/cli': 'lhci',
  '@openapitools/openapi-generator-cli': 'openapi-generator-cli', '@graphql-codegen/cli': 'graphql-codegen',
  '@commitlint/cli': 'commitlint', '@stoplight/spectrum-cli': 'spectral', '@stoplight/spectral-cli': 'spectral',
  '@vscode/vsce': 'vsce', '@swc/cli': 'swc', '@babel/cli': 'babel', '@babel/node': 'babel-node', typescript: 'tsc',
  '@marp-team/marp-cli': 'marp', '@astrojs/check': 'astro', '@shopify/cli': 'shopify', '@capacitor/cli': 'cap',
  '@remix-run/dev': 'remix', '@react-native-community/cli': 'react-native', '@quasar/cli': 'quasar',
  '@11ty/eleventy': 'eleventy', '@vercel/ncc': 'ncc', '@size-limit/preset-app': 'size-limit', 'ts-node-dev': 'ts-node',
  '@anthropic-ai/claude-code': 'claude', '@typescript/native-preview': 'tsgo', pyright: 'pyright',
};

/** Reader lookup by argv[0], tolerant of paths, .exe and package@version forms. Null when the tool is not a dev tool. */
export function dispatch(argv: readonly string[], raw: string): Effect[] | null {
  if (!Array.isArray(argv)) return null;
  const first: unknown = argv[0];
  if (typeof first !== 'string' || !first) return null;
  let name = toolName(first);
  if (!(name in registry)) {
    const bare = first.replace(/^(@[^/@]+\/)?([^@]+)@.*$/, '$1$2').toLowerCase();
    name = BIN_ALIAS[bare] ?? bare.replace(/^@[^/]+\//, '');
    if (!(name in registry)) name = BIN_ALIAS[first.toLowerCase()] ?? name;
  }
  const reader = registry[name];
  if (!reader) return null;
  return reader([name, ...argv.slice(1)], raw);
}
