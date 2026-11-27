/**
 * ECharts core with only the modules our charts use (tree-shaken). Import this from chart
 * components only: they are lazy-loaded (see ./index.ts), so ECharts never lands in a page's
 * first chunk.
 */
import * as echarts from 'echarts/core';
import { BarChart, LineChart, MapChart, ScatterChart } from 'echarts/charts';
import { AriaComponent, GridComponent, MarkLineComponent, TooltipComponent, VisualMapComponent } from 'echarts/components';
import { CanvasRenderer } from 'echarts/renderers';

echarts.use([BarChart, LineChart, MapChart, ScatterChart, GridComponent, TooltipComponent, MarkLineComponent, VisualMapComponent, AriaComponent, CanvasRenderer]);

export { echarts };
