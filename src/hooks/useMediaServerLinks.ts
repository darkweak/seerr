import { isIOS } from '@app/hooks/useDeepLinks';
import type Media from '@server/entity/Media';
import type { MediaServerLink } from '@server/entity/Media';
import { useEffect, useState } from 'react';

const useMediaServerLinks = (media?: Media): MediaServerLink[] => {
  const [useAppLinks, setUseAppLinks] = useState(false);

  useEffect(() => setUseAppLinks(isIOS()), []);

  return (media?.mediaServerLinks ?? []).map((link) => ({
    ...link,
    url: (useAppLinks && link.iOSUrl) || link.url,
  }));
};

export default useMediaServerLinks;
