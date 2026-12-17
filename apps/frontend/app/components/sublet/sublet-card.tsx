// Server component — no 'use client'.
// Only the heart button (CardFavoriteButton) is a client island.
import Link from 'next/link';
import { MapPinIcon, HomeIcon, PencilSquareIcon } from '@heroicons/react/24/outline';
import { CURRENT_USER_ID } from '@/app/lib/mock-data';
import type { PublicSublet } from '@sublet-nu/shared/types';
import { QUARTER_COLORS } from '@/app/lib/definitions';
import CardFavoriteButton from '@/app/components/sublet/card-favorite-button';

/** Hue-tinted placeholder shown when a sublet has no featured image. */
function PlaceholderImage({ hue }: { hue: string }) {
  return (
    <div
      className="w-full h-40 flex items-center justify-center"
      style={{ backgroundColor: `hsl(${hue} 60% 92%)` }}
    >
      <div
        className="w-14 h-14 rounded-2xl flex items-center justify-center"
        style={{ backgroundColor: `hsl(${hue} 55% 75%)` }}
      >
        <HomeIcon className="w-7 h-7 text-white dark:text-neutral-600" />
      </div>
    </div>
  );
}

interface SubletCardProps {
  sublet: PublicSublet;
  initialFavorited?: boolean;
  // Callback is only used when this card appears inside a client tree (e.g. FavoritesPage).
  // When rendered server-side (e.g. browse), it is omitted.
  onFavoriteChange?: (favorited: boolean) => void;
}

export default function SubletCard({
  sublet,
  initialFavorited = false,
  onFavoriteChange,
}: SubletCardProps) {
  const isOwner = sublet.ownerId === CURRENT_USER_ID;

  return (
    <div className="relative rounded-xl border border-gray-200 bg-white overflow-hidden hover:shadow-lg hover:-translate-y-0.5 transition-all duration-200 group">
      {isOwner && (
        <span className="absolute top-2.5 left-2.5 z-10 text-[11px] font-semibold px-2 py-0.5 rounded-full bg-violet-700 text-white shadow-sm">
          Your listing
        </span>
      )}

      {/* Client island — only the heart button is hydrated */}
      <CardFavoriteButton
        initialFavorited={initialFavorited}
        onFavoriteChange={onFavoriteChange}
        isOwner={isOwner}
      />

      <Link href={`/sublet/${sublet.id}`} className="block">
        {sublet.featuredImage ? (
          <img
            src={sublet.featuredImage}
            alt={sublet.title}
            className="w-full h-40 object-cover"
          />
        ) : (
          <PlaceholderImage hue={sublet.imageHue} />
        )}

        <div className="p-3">
          <p className="font-semibold text-gray-900 text-sm leading-snug truncate">
            {sublet.title}
          </p>

          <div className="flex items-center gap-1 mt-0.5 text-xs text-gray-400">
            <MapPinIcon className="w-3 h-3 shrink-0" />
            <span className="truncate">{sublet.city}</span>
          </div>

          <div className="flex items-center gap-2 mt-2 text-xs text-gray-500">
            <span>{sublet.bedroomCount === 0 ? 'Studio' : `${sublet.bedroomCount} bed`}</span>
            <span className="text-gray-200">·</span>
            <span>{sublet.bathroomCount} bath</span>
          </div>

          <div className="flex flex-wrap gap-1 mt-2">
            {sublet.terms.map((term) => (
              <span
                key={term.id}
                className={`text-xs px-2 py-0.5 rounded-full font-medium ${QUARTER_COLORS[term.quarter]}`}
              >
                {term.label}
              </span>
            ))}
          </div>

          <p className="mt-2.5 font-bold text-violet-800 text-sm">
            ${sublet.monthlyRent.toLocaleString()}
            <span className="text-xs font-normal text-gray-400">/mo</span>
          </p>
        </div>
      </Link>

      {/* Edit button is outside the card Link to avoid nested anchors */}
      {isOwner && (
        <div className="px-3 pb-2.5">
          <Link
            href={`/listings/${sublet.id}/edit`}
            className="flex items-center justify-center gap-1 w-full text-xs text-violet-700 border border-violet-200 rounded-md py-1 hover:bg-violet-50 transition-colors"
          >
            <PencilSquareIcon className="w-3 h-3" />
            Edit listing
          </Link>
        </div>
      )}
    </div>
  );
}
