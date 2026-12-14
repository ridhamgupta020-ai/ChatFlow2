import React, { useState } from 'react';

interface AvatarProps {
  src?: string | null;
  name: string;
  size?: 'xs' | 'sm' | 'md' | 'lg' | 'xl';
  isOnline?: boolean;
  className?: string;
}

const SIZE_MAP = {
  xs: 'w-7 h-7 text-[11px]',
  sm: 'w-9 h-9 text-xs',
  md: 'w-11 h-11 text-sm',
  lg: 'w-14 h-14 text-base',
  xl: 'w-20 h-20 text-xl',
};

export const Avatar: React.FC<AvatarProps> = ({
  src,
  name,
  size = 'md',
  isOnline = false,
  className = '',
}) => {
  const [imgFailed, setImgFailed] = useState(false);

  const initials = (name || 'U')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]?.toUpperCase() ?? '')
    .join('');

  return (
    <div className={`relative inline-flex shrink-0 items-center justify-center ${SIZE_MAP[size]} ${className}`}>
      {src && !imgFailed ? (
        <img
          src={src}
          alt={name}
          referrerPolicy="no-referrer"
          onError={() => setImgFailed(true)}
          className="h-full w-full rounded-full object-cover border border-neutral-200 dark:border-neutral-800"
        />
      ) : (
        <div
          aria-label={name}
          className="flex h-full w-full items-center justify-center rounded-full bg-neutral-200 dark:bg-neutral-800 font-display font-semibold text-neutral-800 dark:text-neutral-200 select-none"
        >
          {initials || 'CF'}
        </div>
      )}
      {isOnline && (
        <span
          title="Online"
          className="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-white dark:ring-[#101010]"
        />
      )}
    </div>
  );
};
