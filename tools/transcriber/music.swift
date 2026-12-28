import SoundAnalysis
import AVFoundation
final class O: NSObject, SNResultsObserving {
  func request(_ r: SNRequest, didProduce x: SNResult) {
    guard let c = x as? SNClassificationResult else { return }
    func v(_ n: String) -> Double { c.classification(forIdentifier: n)?.confidence ?? 0 }
    print(String(format: "%.1f,%.2f,%.2f,%.2f", c.timeRange.start.seconds, v("music"), v("singing"), v("speech")))
  }
  func request(_ r: SNRequest, didFailWithError e: Error) { FileHandle.standardError.write("\(e)\n".data(using: .utf8)!) }
}
let a = try SNAudioFileAnalyzer(url: URL(fileURLWithPath: CommandLine.arguments[1]))
let r = try SNClassifySoundRequest(classifierIdentifier: .version1)
r.windowDuration = CMTime(seconds: 3, preferredTimescale: 16000); r.overlapFactor = 0.33
let o = O(); try a.add(r, withObserver: o); a.analyze()
