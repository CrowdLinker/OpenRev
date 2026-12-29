package com.crowdlinker.openrev.kit.demo

import com.crowdlinker.openrev.kit.day
import com.crowdlinker.openrev.kit.start
import java.time.Instant
import java.time.ZoneId
import java.time.ZoneOffset
import java.util.BitSet

/**
 * A made-up business: where its visitors come from, what they look at and what they buy. All of it is fictional: the domains
 * end in `.example`, which nobody can register, except for well-known sites that send traffic.
 */
internal data class DemoCatalog(
    val id: String,
    val name: String,
    val domain: String,
    val timeZone: ZoneId,
    val currency: String,
    val kpiGoal: String,
    /** Visits a day at the start and now. */
    val visits: ClosedFloatingPointRange<Double>,
    /** The share of visits that see the pricing page (or the cart) and sign up, and of those, that pay. */
    val signupRate: Double,
    val purchaseRate: Double,
    val provider: String,
    val sources: List<Source>,
    val places: List<Place>,
    val machines: List<Machine>,
    val pages: List<Page>,
    /** The page that visitors with intent look at. */
    val pricingPage: Int,
    /** First is signing up, second is starting to pay; the others happen along the way. */
    val goals: List<String>,
    val links: List<String>,
    val plans: List<Plan>,
    val funnels: List<Funnel>,
    val spikes: List<Spike>,
    /** Another one makes up other days. */
    val variant: Long = 0,
) {
    class Source(
        val name: String = "",
        val domain: String = "",
        val channel: String,
        val utmSource: String = "",
        val utmMedium: String = "",
        val campaign: String = "",
        val ref: String = "",
        val weight: Double,
        /** How much likelier than average its visitors are to buy. */
        val intent: Double,
    )

    class Place(val country: String, val region: String, val city: String, val latitude: Double, val longitude: Double, val weight: Double)

    class Machine(val device: String, val browser: String, val os: String, val weight: Double)

    /** `entry` and `next`: how often a visit starts here, and how often it goes on here. */
    class Page(val path: String, val entry: Double, val next: Double)

    class Plan(
        val name: String,
        /** Minor units. */
        val price: Double,
        /** Null for something that's bought once. */
        val interval: Interval?,
        val weight: Double,
    ) {
        enum class Interval(val code: String) { MONTH("month"), YEAR("year") }
    }

    class Funnel(val id: String, val name: String, val steps: List<Step>) {
        class Step(val type: String, val value: String? = null, val match: String? = null, val label: String)
    }

    /** Days before today when something made visits jump, and the source it came from. */
    class Spike(val daysAgo: Int, val size: Double, val source: Int)

    // For pictures of the app, whenever they're made

    /** The same business just before 18:41, which the status bar shows, with other made-up days. */
    fun lateDays(now: Instant): List<DemoCatalog> {
        val minute = (now.epochSecond / 60 % 1440).toInt()
        // Between UTC-12 and UTC+12.
        val offset = (18 * 60 + 38 - minute + 1440 + 720) % 1440 - 720
        return (0L until 21L).map { copy(timeZone = ZoneOffset.ofTotalSeconds(offset * 60), variant = it) }
    }

    /**
     * How far today is ahead of yesterday by now, in whichever of the headline's figures is the furthest behind. Revenue, the
     * largest, should be ahead by some more.
     */
    fun progress(now: Instant): Double {
        class Figures(val revenue: Double, val visitors: Double, val conversion: Double)

        val world = DemoWorld(this, now)
        val until = now.toEpochMilli()
        val from = now.day(timeZone).start(timeZone).toEpochMilli()
        fun figures(days: Long): Figures {
            val time = from - days * DemoWorld.DAY until until - days * DemoWorld.DAY
            val sales = world.sales.filter { it.time in time }
            val visitors = BitSet()
            for (visit in world.visits) if (visit.start in time) visitors.set(visit.visitor)
            val count = visitors.cardinality().toDouble()
            return Figures(sales.sumOf { it.revenue }, count, sales.count { it.kind == DemoWorld.Sale.Kind.NEW } / maxOf(1.0, count))
        }
        fun change(a: Double, b: Double) = if (b > 0) a / b - 1 else 0.0
        val today = figures(0)
        val yesterday = figures(1)
        return minOf(change(today.revenue, yesterday.revenue) - 0.1, change(today.visitors, yesterday.visitors), change(today.conversion, yesterday.conversion))
    }

    companion object {
        private val machines = listOf(
            Machine(device = "desktop", browser = "Chrome", os = "macOS", weight = 24.0), Machine(device = "desktop", browser = "Chrome", os = "Windows", weight = 21.0),
            Machine(device = "mobile", browser = "Safari", os = "iOS", weight = 20.0), Machine(device = "mobile", browser = "Chrome", os = "Android", weight = 12.0),
            Machine(device = "desktop", browser = "Safari", os = "macOS", weight = 9.0), Machine(device = "desktop", browser = "Firefox", os = "Linux", weight = 4.0),
            Machine(device = "desktop", browser = "Edge", os = "Windows", weight = 5.0), Machine(device = "tablet", browser = "Safari", os = "iPadOS", weight = 4.0),
            Machine(device = "desktop", browser = "Arc", os = "macOS", weight = 1.0),
        )

        /** With DEMO_GOOD_DAY set, as an environment variable or a system property, it's a day that looks good on pictures. */
        val lumen: DemoCatalog by lazy {
            val wantsGoodDay = System.getenv("DEMO_GOOD_DAY") != null || System.getProperty("DEMO_GOOD_DAY") != null
            if (wantsGoodDay) Instant.now().let { best(made.lateDays(it), it) } else made
        }

        fun best(days: List<DemoCatalog>, now: Instant): DemoCatalog {
            val progress = days.parallelStream().mapToDouble { it.progress(now) }.toArray()
            return days[progress.indices.maxByOrNull { progress[it] } ?: return made]
        }

        private val made = DemoCatalog(
            id = "demo-lumen", name = "Lumen", domain = "lumen.example", timeZone = ZoneId.of("America/New_York"), currency = "USD",
            kpiGoal = "signup", visits = 170.0..690.0, signupRate = 0.05, purchaseRate = 0.2, provider = "stripe",
            sources = listOf(
                Source(channel = "Direct", weight = 21.0, intent = 0.9),
                Source(name = "Google", domain = "google.com", channel = "Organic Search", weight = 22.0, intent = 1.1),
                Source(
                    name = "Google", domain = "google.com", channel = "Paid Search", utmSource = "google", utmMedium = "cpc", campaign = "brand-search", weight = 6.0,
                    intent = 1.5,
                ),
                Source(name = "X", domain = "x.com", channel = "Organic Social", weight = 11.0, intent = 0.5),
                Source(name = "Reddit", domain = "reddit.com", channel = "Organic Social", weight = 6.0, intent = 0.6),
                Source(name = "Hacker News", domain = "news.ycombinator.com", channel = "Organic Social", weight = 5.0, intent = 0.35),
                Source(name = "ChatGPT", domain = "chatgpt.com", channel = "AI", weight = 7.0, intent = 2.4),
                Source(name = "Perplexity", domain = "perplexity.ai", channel = "AI", weight = 3.0, intent = 2.1),
                Source(name = "Claude", domain = "claude.ai", channel = "AI", weight = 2.0, intent = 2.3),
                Source(name = "Newsletter", channel = "Email", utmSource = "newsletter", utmMedium = "email", campaign = "december-digest", weight = 5.0, intent = 2.0),
                Source(name = "Product Hunt", domain = "producthunt.com", channel = "Referral", ref = "producthunt", weight = 3.0, intent = 0.7),
                Source(name = "GitHub", domain = "github.com", channel = "Referral", weight = 4.0, intent = 1.2),
                Source(name = "Bing", domain = "bing.com", channel = "Organic Search", weight = 3.0, intent = 1.0),
                Source(
                    name = "LinkedIn", domain = "linkedin.com", channel = "Paid Social", utmSource = "linkedin", utmMedium = "paid", campaign = "founders-q4",
                    weight = 2.0, intent = 0.8,
                ),
            ),
            places = listOf(
                Place(country = "US", region = "California", city = "San Francisco", latitude = 37.77, longitude = -122.42, weight = 12.0),
                Place(country = "US", region = "New York", city = "New York", latitude = 40.71, longitude = -74.01, weight = 12.0),
                Place(country = "US", region = "Texas", city = "Austin", latitude = 30.27, longitude = -97.74, weight = 7.0),
                Place(country = "GB", region = "England", city = "London", latitude = 51.51, longitude = -0.13, weight = 9.0),
                Place(country = "DE", region = "Berlin", city = "Berlin", latitude = 52.52, longitude = 13.40, weight = 7.0),
                Place(country = "CA", region = "Ontario", city = "Toronto", latitude = 43.65, longitude = -79.38, weight = 6.0),
                Place(country = "IN", region = "Karnataka", city = "Bengaluru", latitude = 12.97, longitude = 77.59, weight = 7.0),
                Place(country = "FR", region = "Île-de-France", city = "Paris", latitude = 48.86, longitude = 2.35, weight = 5.0),
                Place(country = "BR", region = "São Paulo", city = "São Paulo", latitude = -23.55, longitude = -46.63, weight = 4.0),
                Place(country = "AU", region = "New South Wales", city = "Sydney", latitude = -33.87, longitude = 151.21, weight = 4.0),
                Place(country = "NL", region = "North Holland", city = "Amsterdam", latitude = 52.37, longitude = 4.90, weight = 4.0),
                Place(country = "JP", region = "Tokyo", city = "Tokyo", latitude = 35.68, longitude = 139.69, weight = 3.0),
                Place(country = "ES", region = "Catalonia", city = "Barcelona", latitude = 41.39, longitude = 2.17, weight = 3.0),
                Place(country = "SG", region = "", city = "Singapore", latitude = 1.35, longitude = 103.82, weight = 2.0),
                Place(country = "SE", region = "Stockholm", city = "Stockholm", latitude = 59.33, longitude = 18.07, weight = 2.0),
                Place(country = "US", region = "Illinois", city = "Chicago", latitude = 41.88, longitude = -87.63, weight = 2.0),
                Place(country = "US", region = "Washington", city = "Seattle", latitude = 47.61, longitude = -122.33, weight = 2.0),
                Place(country = "PL", region = "Mazovia", city = "Warsaw", latitude = 52.23, longitude = 21.01, weight = 1.5),
                Place(country = "PT", region = "Lisbon", city = "Lisbon", latitude = 38.72, longitude = -9.14, weight = 1.5),
                Place(country = "IE", region = "Leinster", city = "Dublin", latitude = 53.35, longitude = -6.26, weight = 1.5),
                Place(country = "MX", region = "Mexico City", city = "Mexico City", latitude = 19.43, longitude = -99.13, weight = 1.5),
                Place(country = "ZA", region = "Western Cape", city = "Cape Town", latitude = -33.92, longitude = 18.42, weight = 1.0),
                Place(country = "KE", region = "Nairobi", city = "Nairobi", latitude = -1.29, longitude = 36.82, weight = 1.0),
                Place(country = "NZ", region = "Auckland", city = "Auckland", latitude = -36.85, longitude = 174.76, weight = 1.0),
            ),
            machines = machines,
            pages = listOf(
                Page(path = "/", entry = 40.0, next = 12.0), Page(path = "/pricing", entry = 9.0, next = 0.0), Page(path = "/features", entry = 7.0, next = 20.0),
                Page(path = "/blog/stripe-analytics", entry = 12.0, next = 5.0), Page(path = "/blog/why-we-self-host", entry = 11.0, next = 6.0),
                Page(path = "/docs/getting-started", entry = 8.0, next = 15.0), Page(path = "/changelog", entry = 4.0, next = 11.0),
                Page(path = "/compare/spreadsheets", entry = 6.0, next = 6.0),
                Page(path = "/signup", entry = 1.0, next = 0.0), Page(path = "/about", entry = 2.0, next = 7.0),
            ),
            pricingPage = 1, goals = listOf("signup", "subscribe", "watch_demo", "newsletter"), links = listOf("https://github.com/lumen-example/lumen",
            "https://status.lumen.example"),
            plans = listOf(
                Plan(name = "Solo", price = 1900.0, interval = Plan.Interval.MONTH, weight = 50.0),
                Plan(name = "Team", price = 4900.0, interval = Plan.Interval.MONTH, weight = 28.0),
                Plan(name = "Business", price = 14900.0, interval = Plan.Interval.MONTH, weight = 7.0),
                Plan(name = "Solo yearly", price = 19000.0, interval = Plan.Interval.YEAR, weight = 11.0),
                Plan(name = "Team yearly", price = 49000.0, interval = Plan.Interval.YEAR, weight = 4.0),
            ),
            funnels = listOf(
                Funnel(id = "demo-funnel-paid", name = "Homepage to paid", steps = listOf(
                    Funnel.Step(type = "page", value = "/", label = "Homepage"), Funnel.Step(type = "page", value = "/pricing", label = "Pricing"),
                    Funnel.Step(type = "goal", value = "signup", label = "Signed up"), Funnel.Step(type = "payment", label = "Paid"),
                )),
                Funnel(id = "demo-funnel-blog", name = "Blog to signup", steps = listOf(
                    Funnel.Step(type = "page", value = "/blog", match = "starts_with", label = "Read the blog"),
                    Funnel.Step(type = "page", value = "/pricing", label = "Pricing"),
                    Funnel.Step(type = "goal", value = "signup", label = "Signed up"),
                )),
            ),
            spikes = listOf(Spike(daysAgo = 19, size = 2.1, source = 10), Spike(daysAgo = 18, size = 0.9, source = 10), Spike(daysAgo = 52, size = 2.6, source = 5),
            Spike(daysAgo = 160, size = 1.8, source = 4)),
        )

        val fable = DemoCatalog(
            id = "demo-fable", name = "Fable & Clay", domain = "fableandclay.example", timeZone = ZoneId.of("Europe/Paris"), currency = "EUR",
            kpiGoal = "add_to_cart", visits = 110.0..260.0, signupRate = 0.09, purchaseRate = 0.3, provider = "shopify",
            sources = listOf(
                Source(channel = "Direct", weight = 18.0, intent = 1.0),
                Source(name = "Instagram", domain = "instagram.com", channel = "Organic Social", weight = 24.0, intent = 0.8),
                Source(
                    name = "Instagram", domain = "instagram.com", channel = "Paid Social", utmSource = "instagram", utmMedium = "paid_social",
                    campaign = "winter-glazes", weight = 10.0, intent = 1.1,
                ),
                Source(name = "Pinterest", domain = "pinterest.com", channel = "Organic Social", weight = 15.0, intent = 1.2),
                Source(name = "Google", domain = "google.com", channel = "Organic Search", weight = 20.0, intent = 1.3),
                Source(name = "Newsletter", channel = "Email", utmSource = "newsletter", utmMedium = "email", campaign = "new-collection", weight = 7.0, intent = 2.2),
                Source(name = "ChatGPT", domain = "chatgpt.com", channel = "AI", weight = 3.0, intent = 1.8),
            ),
            places = listOf(
                Place(country = "FR", region = "Île-de-France", city = "Paris", latitude = 48.86, longitude = 2.35, weight = 26.0),
                Place(country = "FR", region = "Auvergne-Rhône-Alpes", city = "Lyon", latitude = 45.76, longitude = 4.84, weight = 12.0),
                Place(country = "BE", region = "Brussels", city = "Brussels", latitude = 50.85, longitude = 4.35, weight = 10.0),
                Place(country = "DE", region = "Hamburg", city = "Hamburg", latitude = 53.55, longitude = 9.99, weight = 11.0),
                Place(country = "IT", region = "Lombardy", city = "Milan", latitude = 45.46, longitude = 9.19, weight = 9.0),
                Place(country = "GB", region = "England", city = "Bristol", latitude = 51.45, longitude = -2.59, weight = 8.0),
                Place(country = "DK", region = "Capital Region", city = "Copenhagen", latitude = 55.68, longitude = 12.57, weight = 6.0),
            ),
            machines = machines,
            pages = listOf(
                Page(path = "/", entry = 30.0, next = 10.0),
                Page(path = "/cart", entry = 1.0, next = 0.0), Page(path = "/collections/tableware", entry = 18.0, next = 22.0),
                Page(path = "/products/ember-mug", entry = 16.0, next = 20.0), Page(path = "/products/tide-bowl", entry = 13.0, next = 18.0),
                Page(path = "/products/moss-vase", entry = 9.0, next = 12.0),
                Page(path = "/journal/glazing-at-home", entry = 10.0, next = 6.0), Page(path = "/about", entry = 3.0, next = 6.0),
            ),
            pricingPage = 1, goals = listOf("add_to_cart", "checkout", "newsletter"), links = listOf("https://www.instagram.com/"),
            plans = listOf(
                Plan(name = "Ember mug", price = 3200.0, interval = null, weight = 40.0), Plan(name = "Tide bowl", price = 4800.0, interval = null, weight = 28.0),
                Plan(name = "Moss vase", price = 8900.0, interval = null, weight = 16.0), Plan(name = "Table for four", price = 24500.0, interval = null, weight = 6.0),
            ),
            funnels = listOf(
                Funnel(id = "demo-funnel-shop", name = "Collection to order", steps = listOf(
                    Funnel.Step(type = "page", value = "/collections/tableware", label = "Collection"),
                    Funnel.Step(type = "goal", value = "add_to_cart", label = "Added to cart"),
                    Funnel.Step(type = "payment", label = "Ordered"),
                ))
            ),
            spikes = listOf(Spike(daysAgo = 25, size = 1.4, source = 5)),
        )

        val firstNames = listOf(
            "Amara", "Noah", "Priya", "Mateo", "Ines", "Kenji", "Sofia", "Liam", "Aisha", "Jonas", "Chloe", "Diego", "Hana", "Oscar", "Leila", "Tom",
            "Nadia", "Felix", "Maya", "Ravi", "Elena", "Samuel", "Yuki", "Clara", "Omar", "Freya", "Lucas", "Zoe", "Ivan", "Grace", "Theo", "Mina",
        )
        val lastNames = listOf(
            "Okafor", "Larsen", "Shah", "Reyes", "Moreau", "Tanaka", "Rossi", "Murphy", "Khan", "Weber", "Martin", "Silva", "Sato", "Lind", "Haddad",
            "Baker", "Novak", "Braun", "Cohen", "Iyer", "Popescu", "Wright", "Mori", "Dubois", "Farah", "Nilsen", "Costa", "Adams", "Petrov", "Hughes",
            "Laurent", "Park",
        )

        val all: List<DemoCatalog> by lazy { listOf(lumen, fable) }
    }
}
