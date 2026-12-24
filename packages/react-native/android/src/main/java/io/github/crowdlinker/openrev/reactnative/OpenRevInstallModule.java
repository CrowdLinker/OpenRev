package io.github.crowdlinker.openrev.reactnative;

import android.content.Context;
import android.content.pm.PackageInfo;
import com.android.installreferrer.api.InstallReferrerClient;
import com.android.installreferrer.api.InstallReferrerClient.InstallReferrerResponse;
import com.android.installreferrer.api.InstallReferrerStateListener;
import com.android.installreferrer.api.ReferrerDetails;
import com.facebook.react.bridge.Arguments;
import com.facebook.react.bridge.Promise;
import com.facebook.react.bridge.ReactApplicationContext;
import com.facebook.react.bridge.ReactContextBaseJavaModule;
import com.facebook.react.bridge.ReactMethod;
import com.facebook.react.bridge.ReadableMap;
import com.facebook.react.bridge.WritableMap;
import java.util.concurrent.atomic.AtomicBoolean;

/** Asks Google Play which link led to the install. The Kotlin SDK's PlayInstallReferrer.kt does the same. */
public class OpenRevInstallModule extends ReactContextBaseJavaModule {
    /** The server's too: an update this soon is part of the install. */
    private static final long UPDATE_GAP = 10 * 60_000L;

    OpenRevInstallModule(ReactApplicationContext context) {
        super(context);
    }

    @Override
    public String getName() {
        return "OpenRevInstall";
    }

    /**
     * What is known about this install, or null when it isn't one: an update that brought the SDK to an app people
     * already have. `askAgain`: Google Play had no time. The options are for iOS.
     */
    @ReactMethod
    public void read(ReadableMap options, final Promise promise) {
        final Answer answer = new Answer(promise);
        try {
            Context app = getReactApplicationContext().getApplicationContext();
            PackageInfo info = app.getPackageManager().getPackageInfo(app.getPackageName(), 0);
            // Not judged by the install's age: people also open an app for the first time days after they got it.
            if (info.lastUpdateTime - info.firstInstallTime > UPDATE_GAP) {
                answer.notAnInstall();
                return;
            }
            answer.installedAt = info.firstInstallTime;
            answer.updatedAt = info.lastUpdateTime;
            final InstallReferrerClient play = InstallReferrerClient.newBuilder(app).build();
            play.startConnection(new InstallReferrerStateListener() {
                @Override
                public void onInstallReferrerSetupFinished(final int code) {
                    // Called on the main thread; reading the referrer asks another process.
                    new Thread("OpenRev referrer") {
                        @Override
                        public void run() {
                            finish(play, code, answer);
                        }
                    }.start();
                }

                @Override
                public void onInstallReferrerServiceDisconnected() {
                    answer.give(null, true);
                }
            });
        } catch (Throwable e) {
            // Also a device whose Google Play refuses the connection, and an app that excluded the library.
            answer.give(null, false);
        }
    }

    private static void finish(InstallReferrerClient play, int code, Answer answer) {
        boolean askAgain = code == InstallReferrerResponse.SERVICE_UNAVAILABLE || code == InstallReferrerResponse.SERVICE_DISCONNECTED;
        ReferrerDetails details = null;
        try {
            if (code == InstallReferrerResponse.OK) details = play.getInstallReferrer();
        } catch (Exception e) {
            askAgain = true;
        }
        try {
            play.endConnection();
        } catch (Exception e) {
            // Google Play went away meanwhile.
        }
        answer.give(details, askAgain);
    }

    /** A promise can be answered once, and Google Play can call back twice. */
    private static final class Answer {
        private final Promise promise;
        private final AtomicBoolean given = new AtomicBoolean();
        long installedAt;
        long updatedAt;

        Answer(Promise promise) {
            this.promise = promise;
        }

        void notAnInstall() {
            if (given.compareAndSet(false, true)) promise.resolve(null);
        }

        void give(ReferrerDetails details, boolean askAgain) {
            if (!given.compareAndSet(false, true)) return;
            WritableMap facts = Arguments.createMap();
            if (installedAt > 0) {
                facts.putDouble("installedAt", installedAt);
                facts.putDouble("updatedAt", updatedAt);
            }
            if (details != null && details.getInstallReferrer() != null) {
                facts.putString("referrer", details.getInstallReferrer());
                // The time by Google's clock: the device's can be wrong. Zero without a click.
                long clicked = details.getReferrerClickTimestampServerSeconds();
                if (clicked <= 0) clicked = details.getReferrerClickTimestampSeconds();
                if (clicked > 0) facts.putDouble("clickedAt", clicked * 1000.0);
            }
            facts.putBoolean("askAgain", askAgain);
            promise.resolve(facts);
        }
    }
}
