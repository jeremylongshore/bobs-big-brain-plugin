#!/usr/bin/env node
/**
 * Auto-capture hook (jfv.7) — OFF BY DEFAULT, opt-in, NEVER auto-installed.
 *
 * Thin compatibility shim. Existing installs registered this file in
 * ~/.claude/settings.json through `enable-autocapture.mjs`; it keeps working
 * unchanged. The capture logic now lives behind the host-neutral entry
 * `node plugin-runtime/bootstrap.cjs capture [--host <name>]`
 * (plugin-runtime/capture.cjs), which every supported agent host calls.
 *
 * No --host is passed here on purpose: Grok Build also reads
 * ~/.claude/settings.json hooks, so the payload decides the host label.
 * Guards, consent and behaviour are documented in hooks/README.md.
 */
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
await require('../plugin-runtime/capture.cjs').main({ argv: process.argv.slice(2) });
