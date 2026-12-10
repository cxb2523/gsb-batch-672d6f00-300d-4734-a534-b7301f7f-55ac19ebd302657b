'use strict';
const assert = require('node:assert/strict');

// Regression coverage for the 3D scene lifecycle: theme switches, container
// resizes and auto/manual mode changes must always leave the rendered scene
// consistent with the current configuration and layout, without leaking or
// duplicating Three.js objects across repeated switches.
module.exports = async (browser, url) => {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.setViewport({ width: 1440, height: 900 });

    const setBin = (axis, value) => page.$eval('#bin-' + axis, (el, v) => {
        el.value = v;
        el.dispatchEvent(new Event('change', { bubbles: true }));
    }, value);
    const settle = () => page.waitForFunction(() => packingController === null, { timeout: 60000 });
    const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

    try {
        await page.goto(url, { waitUntil: 'load' });
        await page.waitForSelector('#canvas-container canvas');
        await pause(300);

        // ---- Theme: every themed 3D surface follows the token, in place ----
        await page.evaluate(() => { switchMode('manual'); inventory[0].manualQty = 4; renderInventoryUI(); });
        await page.$eval('.place-one-btn', el => el.click());
        await settle();

        await page.evaluate(() => { window.__gridBefore = gridHelper; });
        for (const theme of ['light', 'dark', 'light', 'dark']) {
            await page.select('#theme-toggle', theme);
            await pause(40);
        }
        await page.select('#theme-toggle', 'light');
        await pause(60);
        const lightScene = await page.evaluate(() => {
            const firstBox = renderedItemMeshes.values().next().value;
            const colorAttr = gridHelper.geometry.getAttribute('color');
            const centerOffset = 20 * 4 * 3;
            return {
                background: '#' + scene.background.getHexString(),
                shell: '#' + containerMesh.material.color.getHexString(),
                edge: '#' + containerEdges.material.color.getHexString(),
                boxEdge: '#' + firstBox.userData.edgeLines.material.color.getHexString(),
                gridMinor: '#' + new THREE.Color(
                    colorAttr.array[0], colorAttr.array[1], colorAttr.array[2]).getHexString(),
                gridMajor: '#' + new THREE.Color(
                    colorAttr.array[centerOffset], colorAttr.array[centerOffset + 1],
                    colorAttr.array[centerOffset + 2]).getHexString(),
                shadowColor: '#' + shadowPlane.material.color.getHexString(),
                shadowOpacity: shadowPlane.material.opacity,
                selection: selectionBoxHelper ? '#' + selectionBoxHelper.material.color.getHexString() : null,
                sameGridInstance: gridHelper === window.__gridBefore,
                expected: {
                    background: sceneColor('background'),
                    shell: sceneColor('shell'),
                    edge: sceneColor('edge'),
                    boxEdge: sceneColor('box-edge'),
                    gridMinor: sceneColor('grid'),
                    gridMajor: sceneColor('grid-major'),
                    shadowColor: sceneColor('shadow-color'),
                    shadowOpacity: Number(sceneColor('shadow-opacity')),
                    selection: sceneColor('selection')
                }
            };
        });
        const { expected, ...actual } = lightScene;
        for (const key of Object.keys(expected)) {
            if (key === 'shadowOpacity') {
                assert.ok(Math.abs(actual.shadowOpacity - expected.shadowOpacity) < 1e-9,
                    'shadow opacity did not follow the light theme token');
            } else if (key === 'selection') {
                if (actual.selection !== null) assert.equal(actual.selection, expected.selection, 'selection outline did not follow the theme');
            } else {
                assert.equal(actual[key], expected[key], `theme mismatch for ${key}`);
            }
        }
        assert.equal(actual.sameGridInstance, true, 'theme switch rebuilt the grid instead of recoloring it');
        console.log('PASS theme switches recolor background, shell, grid, box edges and shadows in place');

        await page.select('#theme-toggle', 'dark');
        await page.select('#theme-toggle', 'light');
        await pause(60);
        const relit = await page.evaluate(() => ({
            shell: '#' + containerMesh.material.color.getHexString(),
            grid: '#' + new THREE.Color(
                gridHelper.geometry.getAttribute('color').array[0],
                gridHelper.geometry.getAttribute('color').array[1],
                gridHelper.geometry.getAttribute('color').array[2]).getHexString(),
            expectedShell: sceneColor('shell'),
            expectedGrid: sceneColor('grid')
        }));
        assert.equal(relit.shell, relit.expectedShell, 'container shell kept a stale theme color');
        assert.equal(relit.grid, relit.expectedGrid, 'floor grid kept a stale theme color');
        console.log('PASS theme round trips leave no stale color on shell, edges or grid');

        // ---- Resource stability across repeated theme/mode/resize cycles ----
        // Settle on a stable reference state first: deselect so the transient
        // selection helper is released, then one mode round trip so the
        // baseline reflects the steady rendered set rather than mid-transition.
        await page.evaluate(() => {
            selectPlacedItemById(null);
            document.getElementById('tab-auto').click();
            document.getElementById('tab-manual').click();
        });
        await pause(60);
        const baseline = await page.evaluate(() => {
            renderer.render(scene, camera);
            return { geos: renderer.info.memory.geometries, children: scene.children.length };
        });
        await page.evaluate(() => {
            for (let i = 0; i < 20; i++) {
                const select = document.getElementById('theme-toggle');
                select.value = i % 2 ? 'light' : 'dark';
                select.dispatchEvent(new Event('change', { bubbles: true }));
                document.getElementById('tab-auto').click();
                document.getElementById('tab-manual').click();
            }
        });
        const afterCycles = await page.evaluate(() => {
            renderer.render(scene, camera);
            const tracked = [...renderedItemMeshes.values()];
            return {
                geos: renderer.info.memory.geometries,
                children: scene.children.length,
                meshes: tracked.length,
                placed: placedItems.length,
                allAttached: tracked.every(mesh => mesh.parent === scene),
                idsMatch: JSON.stringify([...renderedItemMeshes.keys()].sort()) ===
                    JSON.stringify(placedItems.map(item => item.id).sort())
            };
        });
        assert.equal(afterCycles.geos, baseline.geos, `GPU geometries grew after cycles: ${baseline.geos} -> ${afterCycles.geos}`);
        assert.equal(afterCycles.children, baseline.children, `scene children grew after cycles: ${baseline.children} -> ${afterCycles.children}`);
        assert.equal(afterCycles.meshes, afterCycles.placed, 'mode round trips lost or duplicated cargo meshes');
        assert.equal(afterCycles.allAttached, true, 'a tracked cargo mesh was left detached from the scene');
        assert.equal(afterCycles.idsMatch, true, 'rendered cargo ids no longer match the stored layout');
        console.log('PASS repeated theme and mode round trips keep object counts stable with no duplicates');

        // ---- Resize rebuilds every dimension-dependent object together ----
        await setBin('w', 120);
        await setBin('h', 90);
        await setBin('l', 150);
        await pause(120);
        const resized = await page.evaluate(() => {
            const maxDim = Math.max(lastBinDimensions.w, lastBinDimensions.h, lastBinDimensions.l);
            const scale = Math.max(0.25, maxDim / 100);
            const shadowRange = Math.max(60, maxDim * 1.4);
            const tracked = [...renderedItemMeshes.values()];
            return {
                dims: [lastBinDimensions.w, lastBinDimensions.h, lastBinDimensions.l],
                box: [containerMesh.geometry.parameters.width,
                       containerMesh.geometry.parameters.height,
                       containerMesh.geometry.parameters.depth],
                gridScale: gridHelper.scale.x,
                expectedGridScale: scale,
                shadowScale: shadowPlane.scale.x,
                expectedShadowScale: scale * 2,
                shadowRight: dirLight.shadow.camera.right,
                expectedShadowRight: shadowRange,
                axes: axesHelper.position.toArray(),
                expectedAxes: [-lastBinDimensions.w / 2 - Math.max(2, maxDim * 0.12),
                                SCENE_FLOOR_Y + 0.05,
                                -lastBinDimensions.l / 2 - Math.max(2, maxDim * 0.12)],
                gridInScene: gridHelper.parent === scene,
                edgesInScene: containerEdges.parent === scene,
                meshes: tracked.length,
                placed: placedItems.length,
                allAttached: tracked.every(mesh => mesh.parent === scene)
            };
        });
        assert.deepEqual(resized.box, resized.dims, 'container mesh did not rebuild at the new dimensions');
        assert.ok(Math.abs(resized.gridScale - resized.expectedGridScale) < 1e-9, 'floor grid scale did not follow the new size');
        assert.ok(Math.abs(resized.shadowScale - resized.expectedShadowScale) < 1e-9, 'shadow plane did not follow the new size');
        assert.ok(Math.abs(resized.shadowRight - resized.expectedShadowRight) < 1e-9, 'shadow camera did not follow the new size');
        assert.deepEqual(resized.axes, resized.expectedAxes, 'axes helper did not move to the new bin corner');
        assert.equal(resized.gridInScene, true);
        assert.equal(resized.edgesInScene, true);
        assert.equal(resized.meshes, resized.placed);
        assert.equal(resized.allAttached, true);
        console.log('PASS container resize rebuilds frame, grid, axes and shadow range together');

        // ---- Colors survive a resize rebuild ----
        await page.select('#theme-toggle', 'dark');
        await pause(60);
        const themedAfterResize = await page.evaluate(() => ({
            shell: '#' + containerMesh.material.color.getHexString(),
            edge: '#' + containerEdges.material.color.getHexString(),
            expectedShell: sceneColor('shell'),
            expectedEdge: sceneColor('edge')
        }));
        assert.equal(themedAfterResize.shell, themedAfterResize.expectedShell, 'rebuilt container shell ignored the active theme');
        assert.equal(themedAfterResize.edge, themedAfterResize.expectedEdge, 'rebuilt container edges ignored the active theme');

        // ---- Layout identity survives resize and mode round trips ----
        const layoutBefore = await page.evaluate(() => JSON.stringify(
            placedItems.map(item => ({ id: item.id, x: item.x, y: item.y, z: item.z, r: item.rotationType }))
        ));
        await page.evaluate(() => {
            for (let i = 0; i < 8; i++) {
                document.getElementById('tab-auto').click();
                document.getElementById('tab-manual').click();
            }
        });
        const layoutAfter = await page.evaluate(() => JSON.stringify(
            placedItems.map(item => ({ id: item.id, x: item.x, y: item.y, z: item.z, r: item.rotationType }))
        ));
        const identity = await page.evaluate(() => {
            const { l: binL, w: binW } = lastBinDimensions;
            return {
                placed: placedItems.length,
                meshes: renderedItemMeshes.size,
                idsMatch: JSON.stringify(placedItems.map(item => item.id).sort()) ===
                    JSON.stringify([...renderedItemMeshes.keys()].sort()),
                positionsMatch: placedItems.every(item => {
                    const mesh = renderedItemMeshes.get(item.id);
                    if (!mesh) return false;
                    const x = item.x + item.rw / 2 - binW / 2;
                    const y = SCENE_FLOOR_Y + item.rh / 2 + item.y;
                    const z = item.z + item.rd / 2 - binL / 2;
                    return Math.abs(mesh.position.x - x) < 1e-6 &&
                        Math.abs(mesh.position.y - y) < 1e-6 &&
                        Math.abs(mesh.position.z - z) < 1e-6;
                })
            };
        });
        assert.equal(layoutBefore, layoutAfter, 'layout data changed across resize/mode round trips');
        assert.equal(identity.idsMatch, true);
        assert.equal(identity.positionsMatch, true);
        assert.equal(identity.placed, identity.meshes);
        console.log('PASS cargo count, ids and positions survive resize and auto/manual round trips');

        // ---- Hidden helpers stay hidden across a theme switch ----
        await page.$eval('#view-toggle-grid', el => el.click());
        await page.select('#theme-toggle', 'light');
        await pause(50);
        const hidden = await page.evaluate(() => ({ grid: gridHelper.visible, axes: axesHelper.visible }));
        assert.equal(hidden.grid, false, 'theme switch made a hidden grid visible again');
        assert.equal(hidden.axes, false, 'theme switch made hidden axes visible again');
        await page.$eval('#view-toggle-grid', el => el.click());
        console.log('PASS hidden grid and axes stay hidden through theme switches');

        assert.deepEqual(errors, []);
        await page.close();
    } catch (error) {
        await page.close().catch(() => {});
        throw error;
    }
};
