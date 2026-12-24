#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>

// OpenRevInstall.swift. Declared here, because where Xcode puts its own header depends on how the app builds its pods.
@interface OpenRevInstallReader : NSObject
+ (void)readWithAppleAds:(BOOL)appleAds applePostbacks:(BOOL)applePostbacks done:(void (^)(NSDictionary<NSString *, id> *_Nullable facts))done;
@end

@interface OpenRevInstallModule : NSObject <RCTBridgeModule>
@end

@implementation OpenRevInstallModule

RCT_EXPORT_MODULE(OpenRevInstall)

+ (BOOL)requiresMainQueueSetup
{
  return NO;
}

RCT_EXPORT_METHOD(read : (NSDictionary *)options resolve : (RCTPromiseResolveBlock)resolve reject : (RCTPromiseRejectBlock)reject)
{
  [OpenRevInstallReader readWithAppleAds:[options[@"appleAds"] isEqual:@YES]
                          applePostbacks:[options[@"applePostbacks"] isEqual:@YES]
                                    done:^(NSDictionary<NSString *, id> *facts) {
                                      resolve(facts);
                                    }];
}

@end
