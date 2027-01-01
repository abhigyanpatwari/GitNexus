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

function renderGraph(
  props: Parameters<typeof useSigma>[0] = {},
  sizes: { node?: number; edge?: number } = {},
) {
  const ref = createRef<ReturnType<typeof useSigma>>();
  function Canvas() {
    const view = useSigma(props);
    useImperativeHandle(ref, () => view);
    return <div ref={view.containerRef} />;
  }
  const { rerender } = render(<Canvas />);
  const replaceGraph = (next: Graph<SigmaNodeAttributes, SigmaEdgeAttributes>) => {
    // App keys the canvas subtree by repository session.
    rerender(<Canvas key="next-session" />);
    const replacement = ref.current;
    if (!replacement) throw new Error('Replacement canvas did not mount');
    act(() => replacement.setGraph(next));
    return replacement;
  };
  const [graph, , options] = vi.mocked(Sigma).mock.calls[0];
  const view = ref.current;
  const camera = view?.sigmaRef.current?.getCamera();
  if (!view || !options || !camera) throw new Error('Sigma did not initialize');

  const nodeDisplay = (key: string, hidden = false, isHovered = false) => {
    const attrs = { ...node, size: sizes.node ?? node.size, hidden };
    const state = { ...itemState, isHovered, isDragged: false };
    const data = evaluateNodeStyle(options.styles?.nodes, attrs, state, graphState, graph);
    return { ...data, ...options.nodeReducer?.(key, data, attrs, state, graphState, graph) };
  };
  const edgeDisplay = (key: string, relationType = 'CALLS', isHierarchyEdge?: boolean) => {
    const attrs = { relationType, isHierarchyEdge, size: sizes.edge ?? 2, color: node.color };
    const state = { ...itemState, parallelIndex: 0, parallelCount: 1 };
    const data = evaluateEdgeStyle(options.styles?.edges, attrs, state, graphState, graph);
    return { ...data, ...options.edgeReducer?.(key, data, attrs, state, graphState, graph) };
  };
  return { view, graph, options, camera, nodeDisplay, edgeDisplay, replaceGraph };
}

describe('Sigma graph rendering', () => {
  it('stops the renderer before its container is detached on graph replacement', () => {
    vi.useFakeTimers();
    const { view, replaceGraph } = renderGraph({ layoutMode: 'tree' });
    const renderer = view.sigmaRef.current;
    const container = view.containerRef.current;
    if (!renderer || !container) throw new Error('Sigma did not initialize');
    let connectedAtKill = false;
    vi.mocked(renderer.kill).mockImplementation(() => {
      connectedAtKill = container.isConnected;
    });
    const next = new Graph<SigmaNodeAttributes, SigmaEdgeAttributes>();
    next.addNode('next', node);
    const replacement = replaceGraph(next);
    expect(renderer.kill).toHaveBeenCalledTimes(1);
    expect(connectedAtKill).toBe(true);
    expect(container.isConnected).toBe(false);
    expect(replacement.containerRef.current?.isConnected).toBe(true);
    expect(replacement.sigmaRef.current).not.toBe(renderer);
    expect(replacement.sigmaRef.current?.setGraph).toHaveBeenCalledWith(next);
    act(() => {
      vi.runAllTimers();
    });
  });

  it('preserves idle graph styles and only raises the hovered label', () => {
    const { nodeDisplay, edgeDisplay } = renderGraph();
    expect(nodeDisplay('a')).toMatchObject({
      size: node.size,
      color: node.color,
      labelVisibility: 'auto',
    });
    expect(nodeDisplay('a', false, true)).toMatchObject({
      size: node.size,
      labelVisibility: 'visible',
    });
    expect(edgeDisplay('link')).toMatchObject({ color: node.color, size: 2, path: 'curved' });
  });

  it('keeps highlights visible when the input sizes are zero', () => {
    const { graph, nodeDisplay, edgeDisplay } = renderGraph(
      { highlightedNodeIds: new Set(['a', 'b']) },
      { node: 0, edge: 0 },
    );
    graph.addNode('a', node);
    graph.addNode('b', node);
    graph.addEdgeWithKey('link', 'a', 'b');
    expect(nodeDisplay('a').size).toBeCloseTo(12.8);
    expect(edgeDisplay('link').size).toBe(3);
  });

  it('keeps filtered nodes hidden and shows labels for hovered and highlighted nodes', () => {
    const {
      nodeDisplay: display,
      options,
      view,
    } = renderGraph({ highlightedNodeIds: new Set(['match']) });
    expect(options.settings?.itemSizesReference).toBe('screen');
    expect(display('match', true).visibility).toBe('hidden');
    expect(display('match')).toMatchObject({
      label: 'src',
      labelVisibility: 'visible',
      labelPosition: 'above',
      color: '#06b6d4',
    });
    expect(display('other')).toMatchObject({ backdropVisibility: 'hidden', size: 5 });
    expect(display('other', false, true)).toMatchObject({
      backdropVisibility: 'visible',
      backdropColor: '#12121c',
      depth: 'topNodes',
    });

    act(() => view.setSelectedNode('other'));
    expect(display('other').labelVisibility).toBe('visible');
    expect(display('match').labelVisibility).toBe('auto');
  });

  it('prioritizes selection over blast radius and search highlights on both nodes and edges', () => {
    const { graph, view, nodeDisplay, edgeDisplay } = renderGraph({
      highlightedNodeIds: new Set(['a', 'c']),
      blastRadiusNodeIds: new Set(['a', 'b']),
    });
    for (const id of ['a', 'b', 'c', 'd', 'e']) graph.addNode(id, node);
    graph.addEdgeWithKey('both', 'a', 'b');
    graph.addEdgeWithKey('mixed', 'b', 'c');
    graph.addEdgeWithKey('one', 'c', 'd');
    graph.addEdgeWithKey('neither', 'd', 'e');

    expect(nodeDisplay('a')).toMatchObject({ color: '#ef4444', size: 18, zIndex: 3 });
    expect(nodeDisplay('c')).toMatchObject({ color: '#06b6d4', size: 14 });
    expect(nodeDisplay('d')).toMatchObject({ size: 4, zIndex: 0 });
    expect(edgeDisplay('both')).toMatchObject({ color: '#ef4444', size: 6 });
    expect(edgeDisplay('mixed')).toMatchObject({ color: '#06b6d4', size: 6 });
    expect(edgeDisplay('one')).toMatchObject({ size: 1, zIndex: 1 });
    expect(edgeDisplay('neither')).toMatchObject({ size: 0.2, zIndex: 0 });

    act(() => view.setSelectedNode('b'));
    expect(nodeDisplay('b')).toMatchObject({ color: node.color, size: 18, zIndex: 2 });
    expect(nodeDisplay('a')).toMatchObject({ size: 13, zIndex: 1 });
    expect(nodeDisplay('c')).toMatchObject({ size: 13, zIndex: 1 });
    expect(nodeDisplay('d')).toMatchObject({ size: 6, zIndex: 0 });
    expect(edgeDisplay('both')).toMatchObject({ size: 8, zIndex: 2 });
    expect(edgeDisplay('mixed')).toMatchObject({ size: 8, zIndex: 2 });
    expect(edgeDisplay('one')).toMatchObject({ size: 0.3, zIndex: 0 });
  });

  it('animates each effect above the selection and respects hidden nodes', () => {
    vi.useFakeTimers();
    const timing = { startTime: Date.now() - 100, duration: 800 };
    const { nodeDisplay, view } = renderGraph({
      animatedNodes: new Map([
        ['a', { ...timing, type: 'pulse' }],
        ['b', { ...timing, type: 'ripple' }],
        ['c', { ...timing, type: 'glow' }],
      ]),
    });
    act(() => view.setSelectedNode('a'));
    expect(nodeDisplay('a', true).visibility).toBe('hidden');
    expect(nodeDisplay('a')).toMatchObject({ color: '#06b6d4', size: 23, zIndex: 5 });
    expect(nodeDisplay('b')).toMatchObject({ color: '#ef4444', size: 25, zIndex: 5 });
    expect(nodeDisplay('c')).toMatchObject({ color: '#a855f7', size: 20, zIndex: 5 });
    vi.setSystemTime(Date.now() + 200);
    expect(nodeDisplay('a').size).toBe(15);
    expect(nodeDisplay('b').color).toBe('#f87171');
    expect(nodeDisplay('c').color).toBe('#c084fc');
  });

  it.each([true, false])(
    'preserves curved edges and hierarchy styles with filtering %s',
    (filtered) => {
      const { edgeDisplay } = renderGraph({
        visibleEdgeTypes: filtered ? ['DEFINES', 'CONTAINS'] : undefined,
      });
      expect(edgeDisplay('edge', 'CALLS', false).visibility).toBe(filtered ? 'hidden' : 'visible');
      expect(edgeDisplay('edge', 'HAS_METHOD', true)).toMatchObject({
        visibility: 'visible',
        path: 'curved',
        size: 1,
      });
      expect(edgeDisplay('edge', 'HAS_PROPERTY', false)).toMatchObject({
        visibility: 'visible',
        size: 2.4,
      });
      expect(edgeDisplay('edge', 'DEFINES').size).toBe(2);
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
