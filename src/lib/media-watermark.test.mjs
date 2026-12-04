import test from 'node:test';
import assert from 'node:assert/strict';

import {
  extractVideoUrlFromItem,
  extractVideoUrlFromVideoModel,
  resolveWatermarkFreeVideoUrl,
} from './video-results.ts';
import {
  resolveWatermarkFreeImageUrls,
  selectGeneratedImageUrls,
} from './image-results.ts';

test('extractVideoUrlFromVideoModel decodes highest-quality clean Base64 main_url', () => {
  const url720 = 'https://v26-dreamnia.jimeng.com/clean-720p.mp4';
  const url1080 = 'https://v26-dreamnia.jimeng.com/clean-1080p.mp4';
  const videoModel = JSON.stringify({
    video_list: {
      video_1: { definition: '720p', main_url: Buffer.from(url720).toString('base64') },
      video_2: { definition: '1080p', main_url: Buffer.from(url1080).toString('base64') },
    },
  });
  assert.equal(extractVideoUrlFromVideoModel(videoModel), url1080);
});

test('extractVideoUrlFromItem prefers clean video_model and non-watermarked candidates over display_watermark', () => {
  const cleanUrl = 'https://v26-dreamnia.jimeng.com/no-wm-master.mp4';
  const wmItem = {
    item_id: '7633266505479851289',
    video: {
      transcoded_video: {
        origin: {
          video_url: 'https://v3-vlabvod.com/preview.mp4?lr=display_watermark',
          logo_type: 'display_watermark_ending',
        },
      },
      origin_video: {
        video_url: cleanUrl,
        logo_type: '',
      },
    },
  };
  assert.equal(extractVideoUrlFromItem(wmItem), cleanUrl);
});

test('resolveWatermarkFreeVideoUrl upgrades watermarked history item via get_local_item_list video_model', async () => {
  const cleanMaster = 'https://v26-dreamnia.jimeng.com/vip-clean-master.mp4';
  const historyItems = [
    {
      common_attr: { id: '9988776655' },
      video: {
        transcoded_video: {
          origin: {
            video_url: 'https://v3-vlabvod.com/watermarked.mp4?lr=display_watermark',
            logo_type: 'display_watermark_ending',
          },
        },
      },
    },
  ];
  let requestedIds = null;
  const resolved = await resolveWatermarkFreeVideoUrl(historyItems, async (ids) => {
    requestedIds = ids;
    return {
      item_list: [
        {
          item_id: '9988776655',
          video: {
            video_model: JSON.stringify({
              video_list: {
                video_1: {
                  definition: '720p',
                  main_url: Buffer.from(cleanMaster).toString('base64'),
                },
              },
            }),
            transcoded_video: {
              origin: {
                video_url: 'https://v3-vlabvod.com/watermarked.mp4?lr=display_watermark',
                logo_type: 'display_watermark_ending',
              },
            },
          },
        },
      ],
    };
  });
  assert.deepEqual(requestedIds, ['9988776655']);
  assert.equal(resolved, cleanMaster);
});

test('resolveWatermarkFreeVideoUrl falls back gracefully when get_local_item_list fails', async () => {
  const historyItems = [
    {
      item_id: '12345',
      video: {
        transcoded_video: {
          origin: { video_url: 'https://v3-vlabvod.com/fallback.mp4' },
        },
      },
    },
  ];
  const resolved = await resolveWatermarkFreeVideoUrl(historyItems, async () => {
    throw new Error('upstream unavailable');
  });
  assert.equal(resolved, 'https://v3-vlabvod.com/fallback.mp4');
});

test('selectGeneratedImageUrls prefers clean non-watermarked image candidates and unescapes query params', () => {
  const items = [
    {
      image: {
        large_images: [
          {
            image_url: 'https://p3-dreamina-sign.byteimg.com/wm.webp~tplv-watermark.image',
            logo_type: 'ai_watermark',
            width: 2048,
            height: 2048,
          },
          {
            image_url: 'https://p3-dreamina-sign.byteimg.com/clean.webp?a=1\\u0026b=2',
            width: 2048,
            height: 2048,
          },
        ],
      },
    },
  ];
  assert.deepEqual(selectGeneratedImageUrls(items, 1), [
    'https://p3-dreamina-sign.byteimg.com/clean.webp?a=1&b=2',
  ]);
});

test('resolveWatermarkFreeImageUrls upgrades watermarked history image via get_local_item_list and falls back safely', async () => {
  const items = [
    {
      common_attr: { id: 'img-1' },
      image: {
        large_images: [
          {
            image_url: 'https://p3-dreamina-sign.byteimg.com/preview-watermark.webp?logo_type=aigc_wm',
            width: 1024,
            height: 1024,
          },
        ],
      },
    },
  ];
  const upgraded = await resolveWatermarkFreeImageUrls(items, 1, async (ids) => {
    assert.deepEqual(ids, ['img-1']);
    return {
      item_list: [
        {
          item_id: 'img-1',
          image: {
            large_images: [
              {
                image_url: 'https://p3-dreamina-sign.byteimg.com/clean-2k.webp',
                width: 2048,
                height: 2048,
              },
            ],
          },
        },
      ],
    };
  });
  assert.deepEqual(upgraded, ['https://p3-dreamina-sign.byteimg.com/clean-2k.webp']);

  const fallback = await resolveWatermarkFreeImageUrls(items, 1, async () => {
    throw new Error('not supported');
  });
  assert.deepEqual(fallback, [
    'https://p3-dreamina-sign.byteimg.com/preview-watermark.webp?logo_type=aigc_wm',
  ]);
});
