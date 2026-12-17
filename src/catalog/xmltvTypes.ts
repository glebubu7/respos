export interface Programme {
  start: Date;
  stop: Date;
  title: string;
  description: string;
  category: string;
  icon: string;
  catchupId?: string;
}
export interface EpgChannel {
  name: string;
  icon: string;
  aliases?: string[];
}
export interface ParsedEpg {
  channels: Record<string, EpgChannel>;
  programmes: Record<string, Programme[]>;
  channelCatalogComplete?: boolean;
  sourceName?: string;
  tzOffsetMinutes?: number | null;
}
