/**
 * Aggregate functions of ClickHouse 26.12, from system.functions. A name may end with combinators, which follow
 * src/AggregateFunctions/Combinators: sumIf, uniqState, quantilesMergeState. If a new function is missing here, its
 * columns are still found, only their transform is `derive`.
 *
 * `isAggregateChooser` says by position which arguments only choose the rows or the value, and never get into the result.
 * The last combinator takes the last argument:
 *
 *   sumIf(amount, paid)               paid
 *   argMax(price, day)                day
 *   argMaxIf(price, day, paid)        day and paid
 *   sumMergeIf(state, paid)           paid
 *   sumIfMerge(state)                 none: the condition is already in the state
 *   topKWeighted(3)(item, count)      count, but not with 'counts' in the parameters, which returns the sum of it
 *
 * Weights that are a part of a calculation, as in avgWeighted or quantileInterpolatedWeighted, are not choosers.
 */
const names: ReadonlySet<string> = new Set(
	`
		BIT_AND BIT_OR BIT_XOR COVAR_POP COVAR_SAMP MVTEncode STD STDDEV STDDEV_POP STDDEV_SAMP ST_AsMVT ST_ConvexHull
		ST_Intersection ST_Union VAR_POP VAR_SAMP aggThrow analysisOfVariance anova any anyHeavy anyLast
		anyLastRespectNulls anyLast_respect_nulls anyRespectNulls anyValueRespectNulls any_respect_nulls any_value
		any_value_respect_nulls approx_top_count approx_top_k approx_top_sum arbitrary argAndMax argAndMin argMax argMin
		array_agg array_concat_agg avg avgWeighted bitwise_and_agg bitwise_or_agg bitwise_xor_agg bool_and bool_or
		boundingRatio categoricalInformationValue contingency corr corrMatrix corrStable count covarPop covarPopMatrix
		covarPopStable covarSamp covarSampMatrix covarSampStable cramersV cramersVBiasCorrected deltaSum
		deltaSumTimestamp distinctDynamicTypes distinctJSONPaths distinctJSONPathsAndTypes entropy
		estimateCompressionRatio exponentialMovingAverage firstValueRespectNulls first_value first_value_respect_nulls
		flameGraph gini groupArray groupArrayInsertAt groupArrayIntersect groupArrayLast groupArrayMovingAvg
		groupArrayMovingSum groupArraySample groupArraySorted groupBitAnd groupBitOr groupBitXor groupBitmap
		groupBitmapAnd groupBitmapOr groupBitmapXor groupConcat groupConvexHull groupFormat groupNumericIndexedVector
		groupPolygonIntersection groupPolygonUnion groupUniqArray group_concat hierarchicalKMeans histogram
		intervalLengthSum kolmogorovSmirnovTest kurtPop kurtSamp largestTriangleThreeBuckets lastValueRespectNulls
		last_value last_value_respect_nulls lttb mannWhitneyUTest max maxIntersections maxIntersectionsPosition
		maxMappedArrays max_by meanZTest median medianBFloat16 medianBFloat16Weighted medianDD medianDeterministic
		medianExact medianExactHigh medianExactLow medianExactWeighted medianExactWeightedInterpolated medianGK
		medianInterpolatedWeighted medianTDigest medianTDigestWeighted medianTiming medianTimingWeighted merge
		mergedJSONPatch min minMappedArrays min_by nothing nothingNull nothingUInt64 quantile quantileBFloat16
		quantileBFloat16Weighted quantileDD quantileDeterministic quantileExact quantileExactExclusive quantileExactHigh
		quantileExactInclusive quantileExactLow quantileExactWeighted quantileExactWeightedInterpolated quantileGK
		quantileInterpolatedWeighted quantilePrometheusHistogram quantileTDigest quantileTDigestWeighted quantileTiming
		quantileTimingWeighted quantiles quantilesBFloat16 quantilesBFloat16Weighted quantilesDD quantilesDeterministic
		quantilesExact quantilesExactExclusive quantilesExactHigh quantilesExactInclusive quantilesExactLow
		quantilesExactWeighted quantilesExactWeightedInterpolated quantilesGK quantilesInterpolatedWeighted
		quantilesPrometheusHistogram quantilesTDigest quantilesTDigestWeighted quantilesTiming quantilesTimingWeighted
		rankCorr regrAvgX regrAvgY regrCount regrIntercept regrR2 regrSXX regrSXY regrSYY regrSlope regr_avgx regr_avgy
		regr_count regr_intercept regr_r2 regr_slope regr_sxx regr_sxy regr_syy retention sequenceCount sequenceMatch
		sequenceMatchEvents sequenceNextNode simpleLinearRegression singleValueOrNull skewPop skewSamp sparkBar sparkbar
		stddevPop stddevPopStable stddevSamp stddevSampStable stochasticLinearRegression stochasticLogisticRegression
		string_agg studentTTest studentTTestOneSample sum sumCount sumKahan sumMapFiltered sumMapFilteredWithOverflow
		sumMapWithOverflow sumMappedArrays sumWithOverflow theilsU timeSeriesAvgToGrid timeSeriesBottomKMasks
		timeSeriesChangesToGrid timeSeriesCountToGrid timeSeriesDeltaToGrid timeSeriesDerivToGrid
		timeSeriesDoubleExponentialSmoothingToGrid timeSeriesFirstToGrid timeSeriesGroupArray timeSeriesIncreaseToGrid
		timeSeriesInstantDeltaToGrid timeSeriesInstantRateToGrid timeSeriesIntegralToGrid timeSeriesLastToGrid
		timeSeriesLastTwoSamples timeSeriesLimitKMasks timeSeriesLinearRegressionToGrid timeSeriesMadToGrid
		timeSeriesMaxToGrid timeSeriesMinToGrid timeSeriesPredictLinearToGrid timeSeriesPresentToGrid
		timeSeriesQuantileToGrid timeSeriesRateToGrid timeSeriesResampleToGridWithStaleness timeSeriesResetsToGrid
		timeSeriesStddevToGrid timeSeriesStdvarToGrid timeSeriesSumToGrid timeSeriesTimestampOfFirstToGrid
		timeSeriesTimestampOfLastToGrid timeSeriesTimestampOfMaxToGrid timeSeriesTimestampOfMinToGrid
		timeSeriesTopKMasks topK topKWeighted uniq uniqCombined uniqCombined64 uniqExact uniqHLL12 uniqTheta uniqUpTo
		varPop varPopStable varSamp varSampStable welchTTest windowFunnel
	`
		.trim()
		.toLowerCase()
		.split(/\s+/),
);
const combinatorRegex =
	/(?:If|Array|Map|Tuple|SimpleState|State|Merge|MergeState|ForEach|Distinct|OrDefault|OrNull|Resample|ArgMin|ArgMax|Null)$/;

const mergeRegex = /^Merge/;
const choosingCombinators: ReadonlySet<string> = new Set(['If', 'ArgMin', 'ArgMax', 'Resample']);
const secondChoosesRegex =
	/^(?:argmin|argmax|min_by|max_by|grouparrayinsertat|topkweighted|(?:quantiles?|median)(?:deterministic|(?:exact|bfloat16|timing)weighted))$/;

export function isAggregateChooser(name: string, position: number, count: number, parameterCount: number): boolean {
	if (!isAggregateFunction(name)) {
		return false;
	}

	const known: string = name.toLowerCase();
	const combinator: string | undefined = names.has(known) ? undefined : combinatorRegex.exec(name)?.[0];

	if (!combinator) {
		return known === 'sequencenextnode'
			? position !== 1
			: position === 1 && secondChoosesRegex.test(known) && !(known === 'topkweighted' && parameterCount > 2);
	}

	if (mergeRegex.test(combinator)) {
		return false;
	}

	const inner: string = name.slice(0, -combinator.length);

	return choosingCombinators.has(combinator)
		? position === count - 1 || isAggregateChooser(inner, position, count - 1, parameterCount)
		: isAggregateChooser(inner, position, count, parameterCount);
}

export function isAggregateFunction(name: string): boolean {
	return (
		names.has(name.toLowerCase()) ||
		(combinatorRegex.test(name) && isAggregateFunction(name.replace(combinatorRegex, '')))
	);
}
