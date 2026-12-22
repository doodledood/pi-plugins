# Installing resources

## Install the root bundle

The root package lists all included resources. Installing it without filters loads every extension and theme declared in `package.json`:

```bash
pi install git:github.com/doodledood/pi-plugins@main
```

Use this only when you want the full curated resource set.

## Install one resource from the Git repo

Pi's documented Git source installs the repo package. To load one resource from that repo, use an object-form package entry with filters in `~/.pi/agent/settings.json`:

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins@main",
      "extensions": ["packages/extensions/btw/index.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```


Theme example:

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins@main",
      "extensions": [],
      "skills": [],
      "prompts": [],
      "themes": ["packages/themes/graphite/themes/graphite.json"]
    }
  ]
}
```

The BTW example uses the package-root `index.ts` entry declared by `@doodledood/pi-btw`. For example, to load only the OpenAI TTS tool:

```json
{
  "packages": [
    {
      "source": "git:github.com/doodledood/pi-plugins@main",
      "extensions": ["packages/extensions/openai-tts/extensions/openai-tts/index.ts"],
      "skills": [],
      "prompts": [],
      "themes": []
    }
  ]
}
```

Do not rely on undocumented Git subdirectory install syntax.

The examples track the `@main` branch so `pi update --extensions` always reconciles to the latest version. Pin a specific commit (or one of the old historical `@vX.Y.Z` tags) only when you intentionally want a frozen snapshot. [The history was rewritten](adr/20261222-rewrite-public-history-once-to-remove-private-details.md) on 22 December 2026, and no earlier commit ID exists in it, so replace an older commit pin with a tag or the commit's new ID.

## Install one local package after cloning

```bash
git clone https://github.com/doodledood/pi-plugins.git
pi install /path/to/pi-plugins/packages/extensions/bots
pi install /path/to/pi-plugins/packages/extensions/btw
pi install /path/to/pi-plugins/packages/extensions/goal-controller
pi install /path/to/pi-plugins/packages/extensions/herdr-bridge
pi install /path/to/pi-plugins/packages/extensions/panel
pi install /path/to/pi-plugins/packages/extensions/slack-companion
pi install /path/to/pi-plugins/packages/extensions/widget-dock
pi install /path/to/pi-plugins/packages/themes/deep-focus-pi
pi install /path/to/pi-plugins/packages/themes/graphite
```
