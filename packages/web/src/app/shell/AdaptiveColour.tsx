/**
 * Adaptive colour, the controller (mounted once in Layout): while a queue
 * with a cover plays and the theme is Adaptive (Your settings › Appearance), the
 * cover's scheme (scheme.ts, loaded on first use) is written to the --ad-*
 * properties on <html> and data-adaptive turns the theme over to them
 * (ui/styles/adaptive.css). A cover with no usable colour, another theme or
 * the queue closed fades back to the brand values, then lets go.
 */
import { useEffect, useState } from 'react';
import { useThemeChoiceValue } from '../../ui/themes/themeChoice';
import { currentTrack, usePlayerStore } from '../../features/player/engine';
import { applyAdaptive, coverSource, getLoadedScheme, useResolvedDark } from '../../ui/adaptive/adaptiveDom';

export { applyAdaptive, coverSource, useResolvedDark };

export function AdaptiveColour() {
  const adaptive = useThemeChoiceValue().theme === 'adaptive';
  // the playing track's cover: a playlist's tracks each bring their own album's
  const cover = usePlayerStore((s) => (currentTrack(s) ?? s.queue?.tracks[0])?.coverUrl ?? null);
  const dark = useResolvedDark();
  const [source, setSource] = useState<{ url: string; argb: number | null } | null>(null);
  const on = adaptive && !!cover;

  useEffect(() => {
    if (!on || !cover) return;
    let live = true;
    void coverSource(cover).then((argb) => { if (live) setSource({ url: cover, argb }); });
    return () => { live = false; };
  }, [on, cover]);

  const argb = on && source?.url === cover ? source.argb : null;
  // while a new cover is being read, the current colours stay
  const pending = on && source?.url !== cover;
  useEffect(() => {
    if (pending) return;
    const mod = getLoadedScheme();
    applyAdaptive(argb !== null && mod ? mod.adaptiveTokens(argb, dark) : null, dark);
  }, [argb, dark, pending]);

  useEffect(() => () => applyAdaptive(null, dark), []); // eslint-disable-line react-hooks/exhaustive-deps
  return null;
}
