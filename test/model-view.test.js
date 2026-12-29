'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

test('the model is never cut off, also when the camera looks past it', async () => {
  const { PerspectiveCamera, Vector3 } = await import('three');
  const { fitDepth } = await import('../public/js/model-view.mjs');
  const camera = new PerspectiveCamera(35);
  camera.up.set(0, 0, 1);
  for (const distance of [150, 350, 1400, 5000]) {
    for (const degrees of [0, 5, 15, 40]) {
      camera.position.set(0, -distance, 0);
      camera.lookAt(distance * Math.tan((degrees * Math.PI) / 180), 0, 0);
      fitDepth(camera);
      const sight = camera.getWorldDirection(new Vector3());
      const middle = -camera.position.dot(sight);
      const message = `${distance} away, ${degrees} degrees past it`;
      // The model lies in a sphere of radius 100 around the origin. What is behind the camera needs no drawing.
      assert.ok(camera.near <= Math.max(middle - 100, 0.1), message);
      assert.ok(camera.far >= middle + 100, message);
    }
  }
});

test('the orthographic view is never cut off, also when the camera is inside the model', async () => {
  const { OrthographicCamera } = await import('three');
  const { fitDepth } = await import('../public/js/model-view.mjs');
  const camera = new OrthographicCamera();
  camera.up.set(0, 0, 1);
  for (const distance of [20, 350, 1400]) {
    camera.position.set(0, -distance, 0);
    camera.lookAt(0, 0, 0);
    fitDepth(camera);
    assert.ok(camera.near <= distance - 100, `${distance} away`);
    assert.ok(camera.far >= distance + 100, `${distance} away`);
  }
});
