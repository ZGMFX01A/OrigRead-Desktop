/** 只有远端明确报告下载目标缺失时，允许独立的元数据先行应用。 */
export class RemoteBlobMissingError extends Error {
  constructor(readonly hash: string, message: string) {
    super(message)
  }
}
