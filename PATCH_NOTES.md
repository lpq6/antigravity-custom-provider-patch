# Antigravity custom Provider patch

This private repository snapshot contains the locally built custom Provider patch used with Antigravity 2.39.0 on Windows.

## Included patch behavior

- Custom model and Provider catalog support through the desktop settings page.
- OpenAI compatible, Anthropic compatible, Google compatible, local endpoint, and gateway model routes from the source tree.
- Native Cascade interaction handling with the Turbo permission preset and eager command execution behavior.
- Electron 44 gRPC request frame handling fixes used by the desktop patch.
- Deployment scripts and the generated `dist/` output used by the local installation.

## Build and deploy

```powershell
npm ci
npm run build
node scripts/deploy.mjs --resources 'E:\dev\Antigravity\resources'
```

The repository intentionally excludes local API keys, model credentials, browser captures, runtime logs, temporary extraction directories, and deployment backups.
