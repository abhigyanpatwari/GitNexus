import { act, render } from '@testing-library/react';
import Graph from 'graphology';
import { createRef, useImperativeHandle } from 'react';
import Sigma, { DEFAULT_CAMERA_STATE } from 'sigma';
import { evaluateEdgeStyle, evaluateNodeStyle } from 'sigma/types';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { useSigma } from '../../src/hooks/useSigma';
import type { SigmaEdgeAttributes, SigmaNodeAttributes } from '../../src/lib/graph-adapter';

// jsdom has no WebGL context. Keep Sigma's actual paths, styles and camera.
vi.hoisted(() => vi.stubGlobal('WebGL2RenderingContext', { FLOAT: 5126 }));
vi.mock('sigma', async (importOriginal) => {
  const sigma = await importOriginal<typeof import('sigma')>();
  return {
    ...sigma,
    default: vi.fn(
      class {
        camera = new sigma.Camera();
        getCamera = () => this.camera;
        graphToFramedGraph = () => ({ x: 0.25, y: 0.75 });
        on = vi.fn();
        setGraph = vi.fn();
        refresh = vi.fn();
        kill = vi.fn();
      },
    ),
  };
});

afterAll(() => vi.unstubAllGlobals());
afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

const graphState = {
  isIdle: true,
  isPanning: false,
  isZooming: false,
  isDragging: false,
  hasHovered: false,
  hasHighlighted: false,
};
const itemState = {
  isHovered: false,
  isLabelHovered: false,
  isHidden: false,
  isHighlighted: false,
};
const node = {
  x: 120,
  y: -60,
  size: 10,
  color: '#336699',
  label: 'src',
  nodeType: 'Folder',
  filePath: 'src',
} as const;

function renderGraph(props: Parameters<typeof useSigma>[0] = {}) {
  const ref = createRef<ReturnType<typeof useSigma>>();
  function Canvas() {
    const view = useSigma(props);
    useImperativeHandle(ref, () => view);
    return <div ref={view.containerRef} />;
  }
  render(<Canvas />);
  const [graph, , options] = vi.mocked(Sigma).mock.calls[0];
  const view = ref.current;
  const camera = view?.sigmaRef.current?.getCamera();
  if (!view || !options || !camera) throw new Error('Sigma did not initialize');
  return { view, graph, options, camera };
}

describe('Sigma graph rendering', () => {
  it('keeps filtered nodes hidden and shows labels for hovered and highlighted nodes', () => {
    const { graph, options, view } = renderGraph({ highlightedNodeIds: new Set(['match']) });
    function display(key: string, hidden = false, isHovered = false) {
      const attrs = { ...node, hidden };
      const state = { ...itemState, isHovered, isDragged: false };
      const data = evaluateNodeStyle(options.styles?.nodes, attrs, state, graphState, graph);
      return { ...data, ...options.nodeReducer?.(key, data, attrs, state, graphState, graph) };
    }
    expect(options.settings?.itemSizesReference).toBe('screen');
    expect(display('match', true).visibility).toBe('hidden');
    expect(display('match')).toMatchObject({
      label: 'src',
      labelVisibility: 'visible',
      labelPosition: 'above',
      color: '#06b6d4',
    });
    expect(display('other').backdropVisibility).toBe('hidden');
    expect(display('other', false, true)).toMatchObject({
      backdropVisibility: 'visible',
      backdropColor: '#12121c',
      depth: 'topNodes',
    });

    act(() => view.setSelectedNode('other'));
    expect(display('other').labelVisibility).toBe('visible');
    expect(display('match').labelVisibility).toBe('auto');
  });

  it.each([true, false])(
    'preserves curved edges and hierarchy styles with filtering %s',
    (filtered) => {
      const { graph, options } = renderGraph({
        visibleEdgeTypes: filtered ? ['DEFINES', 'CONTAINS'] : undefined,
      });
      function display(relationType: string, isHierarchyEdge: boolean) {
        const attrs = { relationType, isHierarchyEdge, size: 2, color: '#336699' };
        const state = { ...itemState, parallelIndex: 0, parallelCount: 1 };
        const data = evaluateEdgeStyle(options.styles?.edges, attrs, state, graphState, graph);
        return { ...data, ...options.edgeReducer?.('edge', data, attrs, state, graphState, graph) };
      }
      expect(display('CALLS', false).visibility).toBe(filtered ? 'hidden' : 'visible');
      expect(display('HAS_METHOD', true)).toMatchObject({
        visibility: 'visible',
        path: 'curved',
        size: 1,
      });
      expect(display('HAS_PROPERTY', false)).toMatchObject({ visibility: 'visible', size: 2.4 });
    },
  );

  it('focuses once in camera coordinates and fits without interruption', () => {
    vi.useFakeTimers();
    const { view, graph, camera } = renderGraph();
    graph.addNode('src', node);
    act(() => view.focusNode('missing'));
    expect(camera.isAnimating()).toBe(false);
    act(() => view.focusNode('src'));
    vi.runAllTimers();
    expect(camera.getState()).toMatchObject({ x: 0.25, y: 0.75, ratio: 0.15 });
    camera.setState({ x: 0.4 });
    act(() => view.focusNode('src'));
    expect(camera.isAnimating()).toBe(false);
    act(() => view.resetZoom());
    vi.runAllTimers();
    expect(camera.getState()).toEqual(DEFAULT_CAMERA_STATE);
    view.zoomIn();
    vi.runAllTimers();
    expect(camera.ratio).toBeLessThan(1);
    view.zoomOut();
    vi.runAllTimers();
    expect(camera.ratio).toBeCloseTo(1);
  });

  it.each(['tree', 'circles'] as const)('fits the %s layout when it settles', (layoutMode) => {
    vi.useFakeTimers();
    const { view, camera } = renderGraph({ layoutMode });
    const graph = new Graph<SigmaNodeAttributes, SigmaEdgeAttributes>();
    graph.addNode('src', node);
    camera.setState({ ratio: 2 });
    act(() => view.setGraph(graph));
    act(() => {
      vi.advanceTimersByTime(600);
    });
    expect(camera.getState()).toEqual(DEFAULT_CAMERA_STATE);
    camera.setState({ ratio: 2 });
    act(() => {
      vi.runAllTimers();
    });
    expect(camera.getState()).toEqual(DEFAULT_CAMERA_STATE);
  });
});
