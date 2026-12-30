import { useEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { Disc } from "@phosphor-icons/react/Disc";
import { Play } from "@phosphor-icons/react/Play";
import { Pause } from "@phosphor-icons/react/Pause";
import { SpinnerGap } from "@phosphor-icons/react/SpinnerGap";
import { PushPin } from "@phosphor-icons/react/PushPin";
import { parseMetingLibraryUrl } from "../musicSources.ts";
import { getMusicSectionLabel } from "../musicSections.ts";
import { musicSession } from "../musicSession.ts";
import { useMusicLiveMetadata } from "../musicLiveMetadata.ts";
import { useMusicSessionSelector } from "../useMusicSession.ts";
import { activeLyricIndex, centerLyricLine } from "../musicLyrics.ts";
import { contentRoute } from "../routes.ts";
import { useResponsiveImage } from "../useResponsiveImage.ts";
import type { MusicReviewMetadata } from "../types.ts";
import type { LyricLine } from "../musicLyrics.ts";

const EMPTY_LYRICS: readonly LyricLine[] = Object.freeze([]);
const INACTIVE_RECORD_STATE = Object.freeze({
  active: false,
  playing: false,
  loading: false,
  track: undefined,
  activeLine: -1,
  lyrics: EMPTY_LYRICS,
  progress: 0,
});

export function MusicRecord({ entry, eager = false, order = 0 }: { entry: MusicReviewMetadata; eager?: boolean; order?: number }) {
  const live = useMusicLiveMetadata(entry);
  const recordState = useMusicSessionSelector(
    (state) => {
      const active = state.entry?.section === entry.section && state.entry?.slug === entry.slug;
      if (!active) return INACTIVE_RECORD_STATE;
      const playing = state.playing;
      const track = playing ? state.tracks[state.index] : undefined;
      const loading = state.status === "loading";
      const activeLine = playing ? activeLyricIndex(state.lyrics, state.time) : -1;
      const progress = playing && state.duration ? state.time / state.duration * 100 : 0;
      return { active: true, playing, loading, track, activeLine, lyrics: playing ? state.lyrics : EMPTY_LYRICS, progress };
    },
    (a, b) => (
      a.active === b.active
      && a.playing === b.playing
      && a.loading === b.loading
      && a.track === b.track
      && a.activeLine === b.activeLine
      && a.lyrics === b.lyrics
      && a.progress === b.progress
    ),
  );
  const { active, playing, loading, track, activeLine, lyrics, progress } = recordState;
  const lyricScroll = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const container = lyricScroll.current;
    const line = container?.querySelector<HTMLElement>(`[data-line="${activeLine}"]`);
    if (playing && container && line) centerLyricLine(container, line, window.matchMedia("(prefers-reduced-motion: reduce)").matches);
  }, [playing, activeLine, lyrics]);
  const toggle = () => {
    if (active && musicSession.getSnapshot().status === "ready") musicSession.toggle();
    else if (!loading) void musicSession.load({ ...entry, ...live });
  };
  const target = parseMetingLibraryUrl(entry.url);
  const album = entry.section === "albums";
  const artwork = track?.cover && target?.type === "playlist" ? track.cover : live.image;
  const artworkKey = track?.cover && target?.type === "playlist" ? `art:${track.cover}` : "art:collection";
  const copyKey = `copy:${track?.id || "collection"}`;
  const image = useResponsiveImage(artwork, "(max-width: 760px) 44vw, (max-width: 1040px) 30vw, 280px");
  const href = contentRoute("music", entry);
  return <article className={`music-record${album ? " music-record--album" : ""}${active ? " is-active" : ""}${playing ? " is-playing" : ""}`} style={{ "--music-order": order } as CSSProperties}>
    <a className="music-record-art" href={href} aria-label={`聆听 ${live.sourceTitle}`}>
      {image.src ? <img key={artworkKey} {...image} alt={`${live.sourceTitle}的封面`} loading={eager ? "eager" : "lazy"} decoding="async" /> : <Disc className="music-record-fallback" size={68} weight="duotone" />}
      {playing && lyrics.length > 0 && <div className="music-record-lyric" ref={lyricScroll} aria-label="同步歌词">{lyrics.map((line, index) => <p key={`${line.time}-${index}`} data-line={index} className={index === activeLine ? "is-current" : ""}><span>{line.text}</span>{line.translation && <small>{line.translation}</small>}</p>)}</div>}
      <span className="music-record-kind">{getMusicSectionLabel(entry.section)}</span>{entry.featured && <span className="music-record-pinned"><PushPin size={12} weight="fill" />置顶</span>}<div className="music-record-copy" key={copyKey}><h3>{track?.title || live.sourceTitle}</h3><p>{track?.artist || live.sourceMeta || ""}</p></div>
    </a>
    {target && <button aria-label={`${playing ? "暂停" : "播放"} ${live.sourceTitle}`} aria-pressed={playing} aria-busy={loading} onClick={toggle}><span className={`music-control-icon${loading ? " is-loading" : ""}`} key={loading ? "loading" : String(playing)}>{loading ? <SpinnerGap size={20} /> : playing ? <Pause size={20} weight="fill" /> : <Play size={20} weight="fill" />}</span></button>}
    {playing && <div className="music-record-progress" aria-hidden="true"><span style={{ transform: `scaleX(${progress / 100})` }} /></div>}
  </article>;
}
