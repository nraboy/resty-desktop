/**
 * Hover cue for a clickable list card (Repositories, Backup Plans, Schedules). The background
 * replaces the card's own `bg-gray-900`, so its alpha blends over the page (`gray-950`): much
 * below /80 it is indistinguishable from the resting card in dark mode.
 * `group/card` lets ActionButton restyle its own hover, which would otherwise vanish into this tint.
 */
export const CLICKABLE_CARD_HOVER = "group/card hover:border-gray-600 hover:bg-gray-800/80 transition-colors";
