import React from 'react';
import { describePhaseTrack } from '../utils/phaseTrack';
import './phase-track.css';

/** A run's plan as one thin segment per phase, filled by its ticked tasks. */
export default function PhaseTrack({ progress, tone }) {
  const track = describePhaseTrack(progress);
  if (!track) return null;
  return (
    <span className="phase-track" role="img" aria-label={track.words} title={track.words} data-tone={tone}>
      {track.segments.map(segment => (
        <span key={segment.position} className="phase-track-segment" data-state={segment.state} data-current={segment.current || undefined}>
          <span className="phase-track-fill" style={{ width: `${Math.round(segment.fraction * 100)}%` }} />
        </span>
      ))}
    </span>
  );
}
