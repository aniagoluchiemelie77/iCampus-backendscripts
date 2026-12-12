import crypto from 'crypto';

export function prepareLectureData(data) {
  const { lectureType, courseId } = data;
  const appLiveBaseUrl = process.env.APP_LIVE_BASE_URL;

  const processedData = { ...data };

  if (lectureType === 'Online') {
    if (!appLiveBaseUrl) {
      console.error('Environment variable APP_LIVE_BASE_URL is missing.');
      throw new Error('Server configuration error.');
    }

    const baseUrl = appLiveBaseUrl.endsWith('/') ? appLiveBaseUrl : `${appLiveBaseUrl}/`;
    if (courseId) {
      const randomHash = crypto.randomBytes(4).toString('hex');
      processedData.location = `${baseUrl}${courseId}/${randomHash}`;
    } else {
      if (!data.lectureId) {
        throw new Error('A lecture ID is required to generate a meeting link.');
      }
      const guestQuery = data.guestInviteToken
        ? `?guestInviteToken=${encodeURIComponent(data.guestInviteToken)}`
        : '';
      processedData.location = `${baseUrl}session/${encodeURIComponent(data.lectureId)}${guestQuery}`;
    }
  }

  return processedData;
}
