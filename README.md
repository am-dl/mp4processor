# mp4processor

Tags MP4 files, remuxes fragmented MP4 into progressive m4a and repairs audio boxes.

## Use

```js
import { MP4, MP4Cover, remuxFragmentedMp4ToProgressiveM4a } from 'mp4processor';

const audio = new MP4(new Uint8Array(await file.arrayBuffer()));
audio.tags['©nam'] = ['Track Title'];
audio.tags['©ART'] = ['Artist Name'];
audio.tags['covr'] = [new MP4Cover(jpegBytes, MP4Cover.FORMAT_JPEG)];
const tagged = audio.save();

const progressive = remuxFragmentedMp4ToProgressiveM4a(fragmentedBytes);
```
