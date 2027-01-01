import test from 'node:test';
import {verifyNativeHost} from '../../../scripts/smoke-host.mjs';

test('standalone v4 host contract against installed native services',()=>{
 verifyNativeHost();
});
