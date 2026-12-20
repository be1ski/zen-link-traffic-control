# Zen Link Traffic Control

Make [Zen](https://zen-browser.app/)’s Little Zen remember the container you pick for each site, like Little Arc

<img src="demo.webp" alt="After you pick Work for GitHub, the next link opens in Personal without the add-on and in Work with it">

Works for containers that one of your spaces uses.

## Install

> [!WARNING]
> The add-on is unsigned, runs with full browser privileges and updates itself from this repository. The settings in step 2 let any unsigned add-on do the same.

1. Download [zen-link-traffic-control.xpi](https://github.com/be1ski/zen-link-traffic-control/releases/latest/download/zen-link-traffic-control.xpi)
2. In `about:config`, set `xpinstall.signatures.required` to `false` and `extensions.experiments.enabled` to `true`
3. Drag the file into Zen

Manage remembered sites in `about:addons` → **Zen Link Traffic Control** → **Preferences**. To uninstall, remove the add-on there and reset both settings.
