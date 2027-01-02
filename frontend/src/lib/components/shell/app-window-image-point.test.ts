import { expect, test } from 'vitest';
import { appWindowImagePoint } from './app-window-image-point';

test('maps the real decoded image box, not surface or logical geometry', () => {
  const box={left:20,top:40,width:100,height:100};
  const pixels={width:3840,height:640};
  const center=appWindowImagePoint({clientX:70,clientY:90},box,pixels);
  expect(center?.x).toBeCloseTo(.5,12);
  expect(center?.y).toBeCloseTo(.5,12);
  expect(appWindowImagePoint({clientX:70,clientY:41},box,pixels)).toBeNull();
  expect(appWindowImagePoint({clientX:120,clientY:90},box,pixels)).toBeNull();
  expect(appWindowImagePoint({clientX:119.99,clientY:90},box,pixels)?.x).toBeCloseTo(.9999);
  expect(appWindowImagePoint({clientX:20,clientY:90},box,pixels)?.x).toBe(0);
  const narrow={width:640,height:3840};
  expect(appWindowImagePoint({clientX:21,clientY:90},box,narrow)).toBeNull();
  expect(appWindowImagePoint({clientX:70,clientY:140},box,narrow)).toBeNull();
  expect(appWindowImagePoint({clientX:70,clientY:40},box,narrow)?.y).toBe(0);
});
test('fails closed for nonfinite or unavailable image geometry, including zero-sized unloaded images',()=>{
  const box={left:0,top:0,width:100,height:100};
  const pixels={width:12,height:8};
  for (const point of [{clientX:NaN,clientY:50},{clientX:50,clientY:Infinity},{clientX:-.01,clientY:50}])
    expect(appWindowImagePoint(point,box,pixels)).toBeNull();
  for (const size of [{width:0,height:8},{width:1,height:0},{width:Infinity,height:10}])
    expect(appWindowImagePoint({clientX:50,clientY:50},box,size)).toBeNull();
  expect(appWindowImagePoint({clientX:50,clientY:50},{...box,width:0},pixels)).toBeNull();
});
