import type {GalleryState} from './parts.tsx';
import {FIRST_RUN} from './first-run.tsx';
import {BACKUP} from './backup.tsx';
import {SETTINGS} from './settings.tsx';
import {SEND} from './send.tsx';
import {STATUS} from './status.tsx';
import {ACTIVITY_DETAIL} from './activity-detail.tsx';
import {CONTACTS} from './contacts.tsx';
import {RECEIVE} from './receive.tsx';
import {NATIVE} from './native.tsx';
import {UPDATES} from './updates.tsx';
import {PUBLIC} from './public.tsx';

export type {GalleryState} from './parts.tsx';
export {COPIED,MARKUP} from './parts.tsx';

export const STATES:GalleryState[]=[...FIRST_RUN,...BACKUP,...SETTINGS,...SEND,...STATUS,...ACTIVITY_DETAIL,...CONTACTS,...RECEIVE,...NATIVE,...UPDATES,...PUBLIC];
