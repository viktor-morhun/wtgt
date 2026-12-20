import { describe, expect, it } from 'vitest';
import { DIRECT_URL_MAX, isDirect, parseAlias } from '../src';

describe('parseAlias', () => {
  it.each([
    ['https://anilibria.tv/release/tokyo-revengers.html', 'tokyo-revengers'],
    ['anilibria.tv/release/tokyo-revengers.html', 'tokyo-revengers'],
    ['https://aniliberty.top/anime/releases/release/tokyo-revengers', 'tokyo-revengers'],
    ['https://aniliberty.top/anime/releases/release/tokyo-revengers/episodes', 'tokyo-revengers'],
    ['https://anilibria.top/anime/releases/release/chainsaw-man/episodes?x=1', 'chainsaw-man'],
    ['  Tokyo-Revengers ', 'tokyo-revengers'],
    [
      'https://old.yummyani.me/catalog/item/devochka-iz-chuzhezemya-ova-2022',
      'yummy:devochka-iz-chuzhezemya-ova-2022',
    ],
    ['yummyani.me/catalog/item/magicheskaya-bitva?tab=video', 'yummy:magicheskaya-bitva'],
    ['https://ru.yummyani.me/catalog/item/magicheskaya-bitva/', 'yummy:magicheskaya-bitva'],
    ['yummy:magicheskaya-bitva', 'yummy:magicheskaya-bitva'],
    ['https://yummyanime.tv/8522-monolog-farmacevta-3-sezon-n2.html', 'yatv:8522'],
    ['yummyanime.tv/86-tvoe-imja-l1.html#comments', 'yatv:86'],
    ['https://www.yummyanime.tv/index.php?newsid=480', 'yatv:480'],
    ['YATV:8522', 'yatv:8522'],
  ])('%s → %s', (input, alias) => expect(parseAlias(input)).toBe(alias));

  it.each([
    '',
    // без https:// — не ссылка на видео (и не AniLibria)
    'example.com/release/foo.html',
    'http://cdn.example.com/video.mp4',
    'https://user:pass@cdn.example.com/video.mp4',
    'url:ftp://cdn.example.com/video.mp4',
    'https://anilibria.tv/',
    'привет мир',
    'a b',
    'https://yummyani.me/catalog',
    'yummy:',
    'https://yummyanime.tv/index-7',
    'https://yummyanime.tv/',
    'yatv:abc',
    'yatv:0',
  ])('мусор «%s» → null', (input) => expect(parseAlias(input)).toBeNull());
});

describe('видео по прямой ссылке', () => {
  it('https-ссылка не AniLibria и не YummyAnime → url:<ссылка>, регистр пути сохраняется, #… отбрасывается', () => {
    expect(parseAlias('  https://cdn.example.com/Doctor/S05E10.mp4?token=AbC#t=10 ')).toBe(
      'url:https://cdn.example.com/Doctor/S05E10.mp4?token=AbC',
    );
    expect(parseAlias('url:https://cdn.example.com/master.m3u8')).toBe(
      'url:https://cdn.example.com/master.m3u8',
    );
    expect(isDirect('url:https://x.y/z.mp4')).toBe(true);
  });

  it('слишком длинная ссылка — null', () => {
    expect(parseAlias(`https://cdn.example.com/${'a'.repeat(DIRECT_URL_MAX)}.mp4`)).toBeNull();
  });
});
