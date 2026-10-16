import React from 'react';

interface InstantCreateSegmentTabsProps {
  segments: { id: string; name: string }[];
  activeSegmentId: string | null;
  setActiveSegmentId: (id: string | null) => void;
}

export const InstantCreateSegmentTabs: React.FC<InstantCreateSegmentTabsProps> = ({
  segments,
  activeSegmentId,
  setActiveSegmentId,
}) => {
  if (segments.length <= 1) return null;

  return (
    <div className="bg-bg-secondary border-b border-border px-6 py-2 flex items-center gap-2 overflow-x-auto no-drag flex-shrink-0">
      {segments.map((seg) => {
        const isActive = seg.id === activeSegmentId;
        return (
          <button
            key={seg.id}
            onClick={() => {
              setActiveSegmentId(seg.id);
              try {
                const url = new URL(window.location.href);
                url.searchParams.set('segment', seg.id);
                window.history.replaceState(window.history.state, '', url.toString());
              } catch {
                // ignore
              }
            }}
            className={`
              px-4 py-1.5 rounded-lg text-sm font-medium whitespace-nowrap transition-all
              ${isActive ? 'bg-accent-primary text-white' : 'bg-bg-tertiary text-text-secondary hover:text-text-primary'}
            `}
          >
            {seg.name}
          </button>
        );
      })}
    </div>
  );
};
