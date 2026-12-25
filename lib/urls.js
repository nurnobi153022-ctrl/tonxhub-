// APP_URL = Vercel (Mini App + ads),  API_URL = Render (API + bot webhook)
const clean = (u) => String(u || '').replace(/\/+$/, '');
export const APP_URL = clean(process.env.APP_URL) || 'https://tonxhub.vercel.app';
export const API_URL = clean(process.env.API_URL || process.env.RENDER_EXTERNAL_URL) || APP_URL;
