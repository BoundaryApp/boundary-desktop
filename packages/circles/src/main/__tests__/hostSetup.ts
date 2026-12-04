/** Every main-process test file starts with Circles configured with a test host. */
import { configureCircles } from '../circlesHost';
import { testCirclesHost } from './testHost';

configureCircles(testCirclesHost());
