/**
 * Your settings › Appearance: the theme (with the light and dark switch) and
 * the display prefs, the same for everyone, as groups (spec §6): Theme,
 * Sidebar, Albums, Artists, Player. Every choice applies at once and shows no
 * `✓ Saved`: a display pref is this device's and is seen as it changes; the
 * theme, which follows the person between devices, says `Not saved` when its
 * save fails (ThemeSetting). The curation switch lives in Library care's
 * header (spec §4).
 */
import type { ReactNode } from 'react';
import { Button, SegmentedControl, Select, SettingsGroup, SettingsRow } from '../../ui/primitives';
import { useDisplayPrefs } from '../../lib/prefs/displayPrefs';
import { ALBUM_WIDGETS, DEFAULT_ALBUM_WIDGETS, type WidgetPlacement } from '../../lib/prefs/albumWidgets';
import { ThemeSetting } from '../../ui/themes/ThemeSetting';
import { useMediaQuery } from '../../lib/hooks/useMediaQuery';
import { pocketEnabled, turnPocketOff } from '../../lib/offline/pocketSync';

export function AppearanceSection() {
  return <AppearanceSectionView theme={<ThemeSetting />} />;
}

/**
 * The section with its Theme group given (stories pass a ThemeGroup around
 * the gallery alone, no saving to the server). The rest reads this
 * browser's own prefs.
 */
export function AppearanceSectionView({ theme }: { theme: ReactNode }) {
  return <>
    {theme}
    <DisplaySettings />
  </>;
}

/**
 * Sidebar, floating search, album, artist and player display: whether the
 * desktop sidebar is expanded or collapsed to the slim icon rail, whether
 * the whisper-faint top-center search pill shows, the artwork under short
 * albums and where each detail sits in an album's header (the album page's
 * Customize lands on #album-widgets), the artist page's layout, the equalizer
 * glow, and whether this device keeps the offline pocket index (shown
 * resolved: 'auto' reads On on a phone or an installed app).
 */
function DisplaySettings() {
  const [prefs, setPrefs] = useDisplayPrefs();
  const standalone = useMediaQuery('(display-mode: standalone)');
  const coarse = useMediaQuery('(pointer: coarse)');
  const pocketOn = pocketEnabled(prefs.pocketIndex, { standalone, coarse });
  return <>
    <SettingsGroup title="Navigation" meta="Sidebar and top search">
      <SettingsRow as="div" label="Sidebar">
        <SegmentedControl
          size="sm"
          label="Sidebar"
          value={prefs.sidebarMode}
          onChange={(v) => setPrefs({ sidebarMode: v })}
          options={[{ value: 'expanded', label: 'Expanded' }, { value: 'rail', label: 'Icon rail' }]}
        />
      </SettingsRow>
      <SettingsRow as="div" label="Search bar">
        <SegmentedControl
          size="sm"
          label="Search bar"
          value={prefs.showSearchBar ? 'on' : 'off'}
          onChange={(v) => setPrefs({ showSearchBar: v === 'on' })}
          options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
        />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup title="Home" meta="Shelves on the home page">
      <SettingsRow as="div" label="From the vault">
        <SegmentedControl
          size="sm"
          label="From the vault"
          value={prefs.homeVaultShelf ? 'on' : 'off'}
          onChange={(v) => setPrefs({ homeVaultShelf: v === 'on' })}
          options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
        />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup
      id="album-widgets"
      title="Albums"
      after={<div><Button variant="quiet" size="sm" onClick={() => setPrefs({ albumWidgets: DEFAULT_ALBUM_WIDGETS })}>Restore defaults</Button></div>}
    >
      <SettingsRow as="div" label="Show liner notes on album pages">
        <SegmentedControl
          size="sm"
          label="Show liner notes on album pages"
          value={prefs.showAlbumLinerNotes ? 'on' : 'off'}
          onChange={(v) => setPrefs({ showAlbumLinerNotes: v === 'on' })}
          options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
        />
      </SettingsRow>
      <SettingsRow as="div" label="Short albums">
        <SegmentedControl size="sm" label="Short album artwork" value={prefs.shortAlbumArt ? prefs.shortAlbumWaves ? 'waves' : 'still' : 'off'}
          onChange={(v) => setPrefs({ shortAlbumArt: v !== 'off', shortAlbumWaves: v === 'waves' })}
          options={[{ value: 'still', label: 'Still' }, { value: 'waves', label: 'Waves' }, { value: 'off', label: 'Off' }]} />
      </SettingsRow>
      {ALBUM_WIDGETS.map(({ id, label }) => (
        <SettingsRow key={id} as="div" label={label}>
          <Select dense aria-label={label} value={prefs.albumWidgets[id]} onChange={(event) => setPrefs({
            albumWidgets: { ...prefs.albumWidgets, [id]: event.target.value as WidgetPlacement },
          })}>
            <option value="above">Above the title</option>
            <option value="below">Below the artist</option>
            <option value="hidden">Hidden</option>
          </Select>
        </SettingsRow>
      ))}
    </SettingsGroup>
    <SettingsGroup title="Artists">
      <SettingsRow as="div" label="Artist page">
        <SegmentedControl size="sm" label="Artist page" value={prefs.artistLayout} onChange={(v) => setPrefs({ artistLayout: v })} options={[{ value: 'name', label: 'Name first' }, { value: 'albums', label: 'Like albums' }]} />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup title="Player">
      <SettingsRow as="div" label="Equalizer glow">
        <SegmentedControl size="sm" label="Equalizer glow" value={prefs.eqGlow ? 'on' : 'off'} onChange={(v) => setPrefs({ eqGlow: v === 'on' })} options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]} />
      </SettingsRow>
    </SettingsGroup>
    <SettingsGroup title="Offline">
      <SettingsRow as="div" label="Offline pocket index">
        <SegmentedControl
          size="sm"
          label="Offline pocket index"
          value={pocketOn ? 'on' : 'off'}
          onChange={(v) => {
            setPrefs({ pocketIndex: v });
            if (v === 'off') void turnPocketOff().catch(() => undefined);
          }}
          options={[{ value: 'off', label: 'Off' }, { value: 'on', label: 'On' }]}
        />
      </SettingsRow>
    </SettingsGroup>
  </>;
}
