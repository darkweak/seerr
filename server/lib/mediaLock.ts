import AsyncLock from '@server/utils/asyncLock';

// Shared because scans of different services can update the same title at once
const mediaLock = new AsyncLock();

export default mediaLock;
