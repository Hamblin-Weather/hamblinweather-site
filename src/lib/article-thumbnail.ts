import { path } from './paths';

export interface ArticleImage {
  src: string;
  alt: string;
  width?: number;
  height?: number;
  displaySrc?: string;
}

interface ThumbnailData {
  title: string;
  thumbnail?: string;
  thumbnailAlt?: string;
  thumbnailWidth?: number;
  thumbnailHeight?: number;
}

export function articleThumbnail(data: ThumbnailData, articlePath: string, site?: URL): ArticleImage {
  const website = site ?? new URL('https://hamblinweather.com/');
  const article = new URL(articlePath, website);
  article.protocol = 'https:';
  if (data.thumbnail) {
    const image = new URL(data.thumbnail.startsWith('/') ? path(data.thumbnail) : data.thumbnail, article);
    return {
      src: image.href, alt: data.thumbnailAlt || data.title,
      width: data.thumbnailWidth, height: data.thumbnailHeight,
      displaySrc: /^https:\/\//i.test(data.thumbnail) ? image.href : image.pathname + image.search,
    };
  }
  return {
    src: new URL(path('brand/hamblin-weather-social.png'), article).href,
    alt: 'Hamblin Weather', width: 1920, height: 1080,
    displaySrc: path('brand/hamblin-weather-social.png'),
  };
}
