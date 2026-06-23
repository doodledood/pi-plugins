# tool-activity-renderer

Compact custom rendering wrappers for Pi built-in file and shell tools.

## Install

From a local clone:

```bash
pi install /path/to/pi-plugins/packages/extensions/tool-activity-renderer
```

Future npm form:

```bash
pi install npm:@doodledood/pi-tool-activity-renderer
```

From the Git repo with a package filter, add this to `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins@v0.1.0",
      "extensions": ["packages/extensions/tool-activity-renderer/extensions/tool-activity-renderer.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```

## Configuration

See `config/` for safe example config and `profiles/owner/configs/` for the owner's current non-secret defaults.
