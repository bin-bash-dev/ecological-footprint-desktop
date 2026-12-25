window.EFDesktop = window.EFDesktop || {};
window.EFDesktop.manifests = window.EFDesktop.manifests || {};
window.EFDesktop.manifests["fixture-footprint"] = {
  "schema": 1,
  "id": "fixture-footprint",
  "title": "示例课件：什么是生态足迹",
  "source": {
    "name": "fixture-footprint.pptx",
    "sha256": "90352a184026f2ebfa0c874ddda5c3f9f65a631da011997a82241f692d813faf"
  },
  "width": 1920,
  "height": 1080,
  "slides": [
    {
      "id": "slide-1",
      "number": 1,
      "initialFrame": "frames/slide-001-000.webp",
      "transition": {
        "effect": "fade",
        "durationMs": 500
      },
      "groups": []
    },
    {
      "id": "slide-2",
      "number": 2,
      "initialFrame": "frames/slide-002-000.webp",
      "transition": {
        "effect": "fade",
        "durationMs": 500
      },
      "groups": [
        {
          "id": "slide-2-group-1",
          "trigger": "click",
          "segments": [
            {
              "frame": "frames/slide-002-001.webp",
              "effect": "fade",
              "delayMs": 0,
              "durationMs": 500
            },
            {
              "frame": "frames/slide-002-002.webp",
              "effect": "fade",
              "delayMs": 600,
              "durationMs": 500
            },
            {
              "frame": "frames/slide-002-003.webp",
              "effect": "fade",
              "delayMs": 1200,
              "durationMs": 500
            }
          ]
        },
        {
          "id": "slide-2-group-2",
          "trigger": "click",
          "segments": [
            {
              "frame": "frames/slide-002-004.webp",
              "effect": "fade",
              "delayMs": 0,
              "durationMs": 400
            }
          ]
        }
      ]
    },
    {
      "id": "slide-3",
      "number": 3,
      "initialFrame": "frames/slide-003-000.webp",
      "transition": {
        "effect": "fade",
        "durationMs": 500
      },
      "groups": [
        {
          "id": "slide-3-group-1",
          "trigger": "click",
          "segments": [
            {
              "frame": "frames/slide-003-001.webp",
              "effect": "appear",
              "delayMs": 0,
              "durationMs": 0
            }
          ]
        }
      ]
    }
  ]
};
