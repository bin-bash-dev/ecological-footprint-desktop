window.EFDesktop = window.EFDesktop || {};
window.EFDesktop.manifests = window.EFDesktop.manifests || {};
window.EFDesktop.manifests["fixture-capacity"] = {
  "schema": 1,
  "id": "fixture-capacity",
  "title": "示例课件：生态承载力",
  "source": {
    "name": "fixture-capacity.pptx",
    "sha256": "c821cb19c5a4d6b853b8f6b9054c81e1c26eb74ae2b5b9708ae75cdd973c4336"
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
              "durationMs": 400
            }
          ]
        }
      ]
    }
  ]
};
